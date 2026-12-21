# RFID Yelek: Tag Haritalama, Bölgeleme ve Yazma — Teknik Rapor

Bu rapor, depodaki yazılımın ne yaptığını ve nasıl çalıştığını anlatır: donanım, kart yazılımı (ESP32), seri protokol, harita algoritması, bölge şablonu, taglara yazma, eşzamanlılık (görev/thread) yapısı, doğrulama sonuçları ve bilinen sınırlar.

Durum tarihi: 21 Aralık 2026.

---

## 1. Amaç ve genel akış

Eğitim yeleğinin içine bal peteği düzeninde yüzlerce RFID tag dikilidir. Steteskop bu tagları okuyarak hangi vücut bölgesinin üzerinde olduğunu anlar. Bunun için her taga bölgesine uygun veri yazılmalıdır; ama tagların UID'leri rastgeledir ve hangi tagın yeleğin neresinde olduğu baştan bilinmez.

Yazılım bu işi üç aşamada yapar:

1. **Haritalama.** 3×3 okuyuculu bir tarayıcı yelek üzerinde gezdirilir. Hangi okuyucunun hangi anda hangi tagı gördüğünden, tagların birbirine göre yeri (satır ve satır içi sıra) hesaplanır.
2. **Bölgeleme.** Tamamlanan haritaya bir bölge şablonu (ön: A1–A8, K1–K5, Bowel; sırt: P1–P8) oturtulur; her tag bir bölgeye düşer.
3. **Yazma.** Haritada bir bölge seçilir, yazılacak veri atanır, tarayıcı o bölgenin üzerinden geçirilir. Okuyucu atanmış bir tagı gördüğü anda veri yazılır ve geri okunup doğrulanır.

Harita bir kez çıkarılır ve dosyaya kaydedilir. Yazma aşamasında konum tahmini yapılmaz; eşleştirme yalnızca UID ile yapılır.

```
 Yelek (taglar)
      │  13,56 MHz
 3×3 RC522 tarayıcı ──SPI──► ESP32 ──USB seri (115200)──► Web sayfası (Edge/Chrome)
                              │                              │
                              │ @F turları                   ├─ mapper.js   harita
                              │ @D/@W/@X komutları ◄─────────├─ regions.js  bölgeler
                              └ tagmap.c (monitör haritası)  └─ app.js      arayüz, yazma
```

---

## 2. Depo yapısı

| Yol | İçerik |
|---|---|
| `main/main.c` | Ana döngü: okuyucuları sırayla tarar, turları seri porta yazar, komutları işler |
| `main/rc522.c`, `rc522.h` | RC522 sürücüsü: ISO 14443A çakışma çözümü, Ultralight/NTAG bellek komutları |
| `main/tagmap.c`, `tagmap.h` | Kart üstü basit harita (seri monitör için) |
| `web/index.html` | Sayfa düzeni |
| `web/app.js` | Arayüz, seri bağlantı, tarama, çizim, tag okuma/yazma, kaydet/aç |
| `web/mapper.js` | Harita algoritması (tarayıcıda ve Node'da çalışır) |
| `web/regions.js` | Bölge şablonları ve şablonu haritaya oturtma |
| `web/sim.js` | Tarama simülatörü (donanımsız deneme) |
| `web/HARITA-AC.bat` | Sayfayı Edge'de açar |
| `test/*.js` | Node ile çalışan simülasyon testleri |
| `datas/` | Tarama kayıtları (depoya girmez, `.gitignore`) |

---

## 3. Donanım

- **Kart:** ESP32-DevKitC V4 (WROOM-32D).
- **Okuyucular:** 9 adet mini RC522, 3×3 dizili. Üstten bakınca:

  ```
  [1] [2] [3]
  [4] [5] [6]
  [7] [8] [9]
  ```

- **Okuyucu aralığı:** 45 mm yatay, 51 mm dikey.
- **Ortak SPI hattı (VSPI):** MISO 19, MOSI 23, SCK 18, ortak RST 22, saat 1 MHz.
- **SDA (seçim) pinleri:** okuyucu 1–9 için sırasıyla GPIO 25, 26, 4, 21, 16, 17, 27, 32, 33. Seçim hattını yazılım sürer; SPI tarafında tek cihaz tanımlıdır.
- **Taglar:** 7 baytlık UID'li, MIFARE Ultralight / NTAG21x uyumlu. Yelekteki tagların UID'leri `53` ile başlar (NXP değil, uyumlu klon). Tag aralığı yaklaşık 32 mm, satır aralığı yaklaşık 27 mm.

---

## 4. Kart yazılımı (ESP32)

### 4.1 Tarama turu

Ana döngü her turda dokuz okuyucuyu **sırayla** çalıştırır:

1. Okuyucunun antenini aç.
2. 5 ms bekle (tagların enerjilenmesi için).
3. Alandaki tagları oku (`rc522_scan`, okuyucu başına en fazla 4 tag).
4. Anteni kapat.

Aynı anda yalnızca bir anten açıktır. Bunun iki nedeni vardır: komşu antenler birbirini bozmaz, ve bir okuma hangi okuyucudan geldiyse kesin olarak bilinir. Bir tur en az 45 ms sürer (9 × 5 ms bekleme) ve üstüne okuma süreleri eklenir.

### 4.2 Tag okuma (ISO 14443A)

`rc522_scan` bir okuyucunun alanındaki bütün tagları şöyle okur:

1. `REQA` gönderir. Cevap yoksa alanda uyanık tag kalmamıştır.
2. `select_one` ile bir tag seçer. UID üç seviyeye kadar (cascade) bit bit okunur. İki tag aynı anda cevap verip bir bitte çakışırsa RC522 çakışma konumunu bildirir; yazılım o bitte `1` dalını seçip devam eder.
3. Her seviyede UID'nin BCC baytı ve SELECT cevabının CRC'si doğrulanır. Bozuk bir okuma bu yüzden kolay kolay sahte UID üretmez.
4. Seçilen tag `HLTA` ile susturulur; sıradaki `REQA`'ya diğer tag cevap verir.
5. Alanda tag kalmayana ya da sınıra ulaşılana kadar tekrar edilir.

Susturulan tag, anten kapatılıp açılınca yeniden uyanır; bu yüzden her tur baştan okur.

### 4.3 Tag belleği

Bellek 4 baytlık sayfalardan oluşur.

| Sayfa | İçerik | Yazılır mı |
|---|---|---|
| 0–2 | UID, kilit baytları | hayır |
| 3 | Kapasite kabı (OTP) | hayır |
| 4 … son kullanıcı sayfası | Kullanıcı verisi | **evet** |
| sonrası | Dinamik kilit, ayar, şifre | hayır |

Tagın tipi `GET_VERSION` cevabından bulunur:

| Tip | Toplam sayfa | Kullanıcı sayfaları |
|---|---|---|
| NTAG213 | 45 | 4–39 (144 bayt) |
| NTAG215 | 135 | 4–129 |
| NTAG216 | 231 | 4–225 |
| Ultralight EV1 (48 bayt) | 20 | 4–15 |
| Ultralight EV1 (128 bayt) | 41 | 4–35 |
| Tanınmayan | 16 | 4–15 |

Tanınmayan tag bilerek en küçük tip sayılır; böylece ayar sayfalarına yanlışlıkla yazılmaz.

Kullanılan kart komutları: `WUPA` (0x52), `READ` (0x30, bir seferde 4 sayfa), `WRITE` (0xA2, tek sayfa), `GET_VERSION` (0x60). Yazmada tag EEPROM'a yazarken cevap birkaç milisaniye gecikir; bu komutlar için RC522 zaman aşımı 1 ms yerine 10 ms'dir.

Güvenlik kuralları kartta uygulanır (sayfa ayrıca kontrol eder):

- Yazma ve silme yalnızca 4 … son kullanıcı sayfası aralığına yapılır.
- İşlem yalnızca komutta verilen UID'ye uygulanır (`rc522_select_uid`); alandaki diğer taglar susturulur.
- Her yazmadan sonra değer tagdan geri okunur ve karşılaştırılır. Yazma cevabı kaçmış olsa bile sonuç tagdaki gerçek değere göre bildirilir.
- Silme, dolu sayfalara `00 00 00 00` yazar; zaten boş sayfalar atlanır. Sonunda bütün kullanıcı sayfaları yeniden okunup sıfır olduğu doğrulanır.

### 4.4 Kart üstü harita (`tagmap.c`)

Seri monitörde tek başına kullanılabilen basit bir haritadır; web sayfasındaki haritadan bağımsızdır.

- **Yöntem:** Bilinen bir tag hangi okuyucuda görülüyorsa tarayıcının o anki konumu oradan bulunur; aynı turda görülen diğer taglar okuyucularının yerine göre yerleşir. Konum her turda hareketli ortalamayla güncellenir.
- **Parçalar:** Bilinen tag içermeyen bir tur yeni, bağımsız bir parça başlatır; iki parçadan tag aynı turda görülünce parçalar birleştirilir.
- **Kilitleme (`k`):** Ana parçadaki taglar sabitlenir. Sonraki turlarda tarayıcının yeri yalnızca sabit taglardan bulunur; yeni taglar "aday" olur ve tutarlı ölçüm biriktirince (8 ölçümden en az 6'sı, 5'i birbirini tutuyorsa) kendiliğinden sabitlenir. Sabit taglarla çelişen tur atılır.
- **Sınır:** En fazla 400 tag. Tarayıcının döndürülmediğini varsayar. **Dikdörtgen ızgara** kullanır; bal peteği dizilimde satırları böler. Geçerli harita web sayfasındakidir.

Monitör tuşları: `h` haritayı yaz, `k` kilitle, `s` sıfırla, `f` `@F` satırlarını aç/kapat.

---

## 5. Seri protokol

115200 baud, satır tabanlı metin. `@` ile başlayan satırlar makine içindir; diğerleri insan içindir (kart üstü haritanın çıktısı).

**Karttan sayfaya:**

| Satır | Anlamı |
|---|---|
| `@R,<n>,<1/0 × n>` | Okuyucu durumu; açılışta ve her 2 saniyede bir |
| `@F,<ms>,<o1>,…,<o9>` | Bir tarama turu. `<oX>`: X. okuyucunun gördüğü UID'ler, `;` ile ayrılmış |

Hiçbir okuyucu tag görmüyorsa `@F` gönderilmez; yalnızca tag görülen turlardan sonraki ilk boş tur bir kez gönderilir ("tarama kesildi" işareti).

**Sayfadan karta:**

| Komut | İşlem |
|---|---|
| `@D,<okuyucu>,<uid>` | Tagın bütün belleğini oku |
| `@W,<okuyucu>,<uid>,<sayfa>,<8 hex>` | Bir sayfaya 4 bayt yaz |
| `@X,<okuyucu>,<uid>` | Bütün kullanıcı sayfalarını sıfırla |

**Cevaplar:**

| Satır | Anlamı |
|---|---|
| `@V,<okuyucu>,<uid>,<sürüm 16 hex ya da ->,<toplam sayfa>,<son kullanıcı sayfası>` | Tag tipi |
| `@M,<okuyucu>,<uid>,<sayfa>,<32 hex>` | O sayfadan başlayan 4 sayfa |
| `@D,ok,…` | Okuma bitti |
| `@W,ok,<okuyucu>,<uid>,<sayfa>,<8 hex>` | Yazıldı ve geri okundu |
| `@X,ok,<okuyucu>,<uid>,<yazılan sayfa>` | Silindi ve doğrulandı |
| `@E,<D\|W\|X>,<mesaj>` | Hata |

---

## 6. Eşzamanlılık (görev / thread) yapısı

Sistemde iş parçacığı yarışı yoktur: hem kart hem sayfa tek akışta çalışır. Sıralamayı aşağıdaki kurallar sağlar.

### 6.1 Kart: tek görev, tek döngü

Kart yazılımı ek FreeRTOS görevi **oluşturmaz**. Her şey `app_main`'in çalıştığı ana görevde, tek bir sonsuz döngüde yapılır:

```
döngü:
  1. dokuz okuyucuyu sırayla tara           (anten aç → 5 ms → oku → anten kapat)
  2. turu @F satırı olarak yaz
  3. turu kart üstü haritaya işle           (tagmap_frame)
  4. seri girişi boşalt                      (tuşlar, '@' ile başlayan komut satırları)
       komut satırı tamamlandıysa hemen işle (handle_command)
  5. 2 saniye geçtiyse @R durum satırını yaz
  6. vTaskDelay(1 ms)
```

Bu yapının sonuçları:

- **Kilit gerekmez.** SPI hattına, okuyucu durumlarına ve harita tablolarına yalnızca bu görev dokunur; mutex ya da kuyruk yoktur.
- **Komut tarama turunun arasına girer, ortasına girmez.** Bir `@D/@W/@X` komutu 4. adımda işlenir; o sırada bütün antenler kapalıdır. Komut kendi okuyucusunun antenini açar, işini bitirir, kapatır. Komut sürerken tarama durur (`@F` gelmez), bitince kaldığı yerden devam eder.
- **Seri giriş bloklamaz.** `getchar()` veri yoksa hemen döner. `@` ile başlayan karakterler satır sonuna kadar 64 baytlık tamponda biriktirilir; `@` ile başlamayan tek karakterler monitör tuşu sayılır.
- **Bekleme noktaları:** Antenin enerjilenmesi (`vTaskDelay`, 5 ms) ve tur sonu (1 ms) işlemciyi diğer sistem görevlerine bırakır. Tag cevabı beklenirken RC522'nin kesme bayrağı yoklanır (en fazla 20 ms); kesme hattı kullanılmaz.
- **Bellek:** Ana görevin yığını küçüktür (3584 bayt). Harita tabloları ve tur tamponları bu yüzden yığında değil, statik bellekte durur.
- **Tik hızı:** `CONFIG_FREERTOS_HZ=1000`; 1 ms ve 5 ms'lik beklemeler bu sayede gerçekten o kadar sürer.

### 6.2 Web sayfası: tek thread, olay döngüsü

Sayfada Web Worker **yoktur**; bütün kod tarayıcının ana thread'inde, olay döngüsünde çalışır. Aynı anda yürüyen işler şunlardır:

| İş | Tetikleyen | Ne yapar |
|---|---|---|
| Seri okuma döngüsü (`readLoop`) | `await reader.read()` | Gelen metni satırlara böler, her satırı `handleLine`'a verir |
| Satır işleme (`handleLine`) | her satır | Bellek cevabı mı, durum mu, tur mu ayırır; turu canlı kutulara, tag listesine, yazma kuyruğuna ve (tarama açıksa) kayda işler |
| Canlı harita | 3 saniyede bir zamanlayıcı | Yeni tur geldiyse haritayı az yinelemeyle yeniden hesaplar |
| İstatistik | 300 ms'de bir zamanlayıcı | Tur ve tag sayaçları |
| Tag listesi | 500 ms'de bir zamanlayıcı | Son 3 saniyede görülen taglar |
| Harita hesabı (`compute`) | tarama bitince, dosya açılınca, zamanlayıcı | `Mapper.buildMap` |
| Kart komutları (`memRequest`) | kullanıcı ya da yazma kuyruğu | Komutu gönderir, cevabı bekler |

Sıralamayı sağlayan kurallar:

- **Harita hesabı ana thread'i tutar.** Hesap eşzamanlı (senkron) çalışır: 26 tagda anlık, 181 tagda yaklaşık 4,5 saniye. Bu sürede sayfa donar ve gelen seri veri tarayıcının tamponunda bekler; hesap bitince sırayla işlenir, tur kaybolmaz. `state.computing` bayrağı iki hesabın üst üste başlamasını engeller; hesap "hesaplanıyor" yazısı çizilebilsin diye 30 ms gecikmeyle başlatılır.
- **Aynı anda tek kart komutu.** `mem.busy` bayrağı doluyken yeni bir okuma, yazma ya da silme başlatılmaz; düğmeler kapanır ve toplu yazma kuyruğu bekler. Her komut bir söz (promise) olarak bekletilir (`mem.pending`); kartın `…,ok` ya da `@E` satırı gelince çözülür, 5 saniyede cevap gelmezse zaman aşımına düşer.
- **Toplu yazma tur geldikçe ilerler.** `jobTick` her `@F` satırında çağrılır: kart meşgul değilse, o turda görülen ve bekleyen işlemi olan ilk tag için `jobWrite` başlatılır. Başarısız olan tag 700 ms sonra, yeniden görülünce tekrar denenir.
- **Seri yazma.** Her gönderimde yazıcı kilidi alınıp bırakılır; komutlar zaten `mem.busy` ile sıraya girdiği için satırlar karışmaz.

### 6.3 Kart ile sayfa arasındaki sıra

```
Sayfa                               Kart
  │  ◄──── @F (tag X, okuyucu 5) ────  tarama turu
  │  jobTick: X'e veri atanmış
  │  ──── @D,5,X ───────────────────►  tur biter, komut işlenir
  │  ◄──── @V, @M…, @D,ok ──────────   (tarama bu sırada durur)
  │  ──── @W,5,X,4,…  ──────────────►
  │  ◄──── @W,ok ───────────────────
  │  ──── @D,5,X ───────────────────►  doğrulama okuması
  │  ◄──── @D,ok ───────────────────
  │  X yeşile döner
  │  ◄──── @F … ────────────────────   tarama devam eder
```

---

## 7. Harita algoritması (`web/mapper.js`)

### 7.1 Girdi ve temel fikir

Girdi yalnızca şudur: her turda her okuyucunun gördüğü UID'ler. Tag konum söylemez. Konum bilgisi, okuyucuların tarayıcı üzerindeki yerinin sabit ve bilinir olmasından çıkar:

- **Aynı turda farklı okuyucular.** 1. okuyucu A'yı, 2. okuyucu B'yi görüyorsa B, A'nın yaklaşık 45 mm sağındadır.
- **Aynı okuyucuda art arda.** Tarayıcı kayarken aynı okuyucu önce A'yı, sonra B'yi görürse ikisi yakındır.
- **Tarayıcının hareketi.** Bir tag önce 2., sonra 1. okuyucuda görülüyorsa tarayıcı sağa kaymıştır; böylece her turdaki tarayıcı konumu da çözülür.

Tek tek kaba olan bu ipuçları binlerce turda birbirini sınırlar.

### 7.2 Adımlar

**1) Turların hazırlanması (`prepareFrames`).** Art arda gelen birebir aynı turlar tek turda birleştirilir ve ağırlığı artırılır. Boş tur ya da 400 ms'den uzun boşluk yeni bir "kesit" başlatır; hareket sürekliliği yalnızca kesit içinde varsayılır.

**2) Mesafe grafı.** Her tag çifti için bir mesafe tahmini toplanır:

- Aynı turda farklı okuyucularda görülenler: okuyucuların arasındaki mesafe.
- Aynı turda aynı okuyucuda görülenler: okuma yarıçapı.
- Aynı kesitte art arda turlarda aynı okuyucuda görülenler: okuma yarıçapı.

Bir çift için birden çok tahmin varsa ortalaması alınır.

**3) Bağlı parçalar.** Graf parçalara ayrılır. Birbiriyle hiç birlikte görülmemiş tag grupları ayrı parça olur ve ayrı çözülür (örnek: taramaya karışan yabancı bir tag). Sayfa birden çok parça varsa uyarır.

**4) İlk yerleşim (`initialLayout`).** Graf üzerinde bütün çiftler arası en kısa yollar hesaplanır, ardından klasik çok boyutlu ölçekleme (MDS) ile iki boyutlu ilk konumlar bulunur.

**5) Yansıma seçimi.** MDS sonucun aynadaki görüntüsünü de verebilir. İki yön de kısa bir iyileştirmeyle denenir; hatası küçük olan seçilir. Okuyucu düzeni sabit olduğu için sağ ve sol karışmaz.

**6) Dönüşümlü iyileştirme (`refine`).** İki adım tekrar edilir:

- Her turun tarayıcı duruşu (konum ve açı), o turda görülen tagların konumlarına oturtulur; yalnızca dönme ve öteleme, yansıma yok.
- Her tagın konumu, onu gören okuyucuların o anki konumlarının ortalaması yapılır.

Çok uzaktaki bir tagı okumuş gibi görünen aykırı okumalar ayıklanır.

**7) Ölçek düzeltmesi (`estimateScale`).** En küçük kareler çözümü haritayı sistematik olarak küçültür. Gerçek ölçek veriden bulunur: aynı okuyucunun aynı turda gördüğü iki tagın arası yalnızca okuma gürültüsüdür; farklı okuyucularda buna okuyucu aralığı eklenir. İkisinin farkından ölçek çıkar; okuma yarıçapını bilmek gerekmez.

**8) Yön hizalama.** Harita, tarayıcının ortalama duruşuna göre döndürülür: tarayıcının üst kenarı haritada da yukarıda olur.

**9) Birlikte çözüm (`jointRefine`).** 6. adım her okumayı "tag okuyucunun tam altında" sayar. Taglar okuyucu aralığından sık dizildiğinde bu, haritayı şişirir ve az okunan tagları komşu satıra yapıştırır. Son adımda tag konumları ve her turun tarayıcı duruşu tek bir maliyet fonksiyonunda birlikte çözülür:

- **Okuma terimi:** Tag, okuyucunun yarıçapı içindeyse neredeyse serbesttir (hafif çekim); dışına taşarsa karesel ceza alır.
- **Hareket terimi:** Aynı kesitte art arda turlar arasında tarayıcı az yer değiştirir (hız ve ivme cezası).
- Duran tarayıcının tekrar eden turları ağırlıkta 3 ile sınırlanır; uzun bekleme haritayı ezmez.

Çözüm Adam ile gradyan inişidir. Üç tagdan küçük parçalarda bu adım atlanır.

**10) Bal peteği oturtma (`toHex` / `hexFit`).** Sürekli konumlar, "satır ve satır içi sıra" adresine çevrilir:

- **Tek sıra kontrolü:** Noktalar bir doğru üzerindeyse kafes aranmaz; doğru boyunca sıralanır (düz şerit).
- **Kafes arama:** Altıgen kafesin eğimi (−30° … +30°, 1,5° adımla), tag aralığı ve satır yüksekliği taranır. Tag aralığı biliniyorsa (varsayılan 32 mm) onun ±%15'inde aranır; bilinmiyorsa en yakın komşu mesafesinin 0,8–2,6 katında.
- **Puanlama:** En iyi 40 aday için taglar en yakın boş düğüme atanır (çok okunan tag önce). Puan; düğüme uzaklık, satırlardaki boşluk oranı, yerinden oynayan tag oranı, satır yüksekliğinin ideal altıgenden sapması ve eğimden oluşur. Eşit uyumda az eğimli kafes seçilir.
- **Satır gevşetme:** Tek ve katı bir kafes büyük haritadaki yerel sapmalara uymaz. Her satırın kendi doğrusu ve kendi adımı o satıra atanan taglardan çıkarılır; taglar bu yerel düğümlere yeniden atanır (en çok 6 tur).
- **Kenar satırı içeri katlama:** En dış satırdaki bir tag komşu satırla aynı hizadaysa (ayrı satır olduğuna dair dikey kanıt yoksa) ve iki satır içerideki eş düğümü boşsa oraya alınır.

Çıktı her tag için `row` (1 = en üst), `col` (satır içi sıra) ve `hx` (yarım tag adımıyla yatay konum) değerleridir. Petek yerine dikdörtgen ızgara da seçilebilir (`toGrid`).

### 7.3 Ayar değerleri

| Değer | Varsayılan | Kaynağı | Etkisi |
|---|---|---|---|
| Okuyucu düzeni | `123456789` | PCB | Yön bilgisinin kaynağı; yanlışsa harita bozulur |
| Okuyucu aralığı | 45 / 51 mm | PCB ölçüsü | Ölçek; biraz yanlış olsa dizilim değişmez |
| Okuma yarıçapı | 22,5 mm (aralığın yarısı) | varsayım | Az hassas; birlikte çözümde 18 mm kullanılır |
| Tag aralığı | 32 mm | Kayıtlarda 31,5–33,4 mm ölçüldü | Zayıf veride kafesin yanlış aralığa kaymasını önler; 0 = veriden tahmin et |
| Dizilim | Petek | Yelek | Dikdörtgen ızgara seçilebilir |

### 7.4 Haritanın doğruluğunu belirleyenler (önem sırasıyla)

1. **Tarama kapsamı.** Her tag birden çok okuyucuyla, hem yatay hem dikey geçişte görülmeli.
2. **Tarayıcının döndürülmemesi.** Yön ipuçları tarayıcının kendi eksenlerine göredir.
3. **Petek varsayımı.** Ham konumlardaki birkaç milimetrelik hatayı siler.
4. **Tag aralığı.** İyi veride gereksiz, zayıf veride sigorta.
5. **Okuyucu aralığı ve okuma yarıçapı.** Yalnızca ölçeği ve ince ayarı etkiler.

### 7.5 Tarama yöntemi

1. Yeleği düz serin, çevredeki başka tagları uzaklaştırın.
2. Tarayıcıyı baştan sona aynı yönde tutun; döndürmeyin.
3. Yatay şeritler: her satırda soldan sağa ve geri, her seferinde bir tag satırı (yaklaşık 2,5 cm) aşağı kayarak.
4. Dikey geçişler: 4–5 yerden yukarıdan aşağı ve geri. Satırların alt alta sırası bu geçişlerden gelir.
5. Hız saniyede 1–2 cm. Az okunan taglar haritada turuncu görünür; turuncu kalmayınca bitirin.

---

## 8. Bölge şablonu (`web/regions.js`)

### 8.1 Şablonun yapısı

Her şablon iki şey taşır:

- **Bölgeler.** Her bölge bir ya da birkaç dikdörtgendir, `[u0, v0, u1, v1]`. `u` haritada soldan sağa 0–1, `v` yukarıdan aşağı 0–1. Bir tag, listede kendisini içeren **ilk** bölgeye girer; bu yüzden küçük bölgeler (kalp) büyüklerden (akciğer) önce yazılır.
- **Referans yerleşim.** O yüzdeki tagların beklenen dizilişi: satır satır, yarım tag birimiyle başlangıç ve adet.

Yön, yeleğe karşıdan bakan kişinin gördüğü gibidir.

**Ön şablon** (17 satır: 12 göğüs, 2 boş, 3 bağırsak; 181 tag):

| Bölge | Yeri |
|---|---|
| A1 / A2 | Satır 1–3, sağ / sol |
| K1 | Satır 2–3, orta hattın solu |
| K2 | Satır 2, orta hattın sağı |
| K3 | Satır 3–4, orta hattın sağı |
| K4 | Satır 5–6, orta hattın sağı |
| K5 | Satır 7, orta hattan sağa uzanan bant |
| A4 / A3 | Satır 4–7, sağ / sol |
| A5 / A6 | Satır 8–9, sağ / sol |
| A8 / A7 | Satır 10–12, sağ / sol |
| Bowel | Satır 15–17 |

**Sırt şablonu** (15 satır, 185 tag):

| Satırlar | Sol | Sağ |
|---|---|---|
| 1–4 | P1 | P2 |
| 5–8 | P4 | P3 |
| 9–11 | P5 | P6 |
| 12–15 | P8 | P7 |

### 8.2 Şablonu haritaya oturtma (`fit`)

Şablon haritanın dış kenarlarına gerilmez; bir kenar tagı okunmasa bütün bölgeler kayardı. Bunun yerine haritanın biçimi referans yerleşimle karşılaştırılır:

1. Referans yerleşimden bir "dolu hücre" maskesi çıkarılır.
2. Harita bu maskenin üzerinde tam satır ve yarım tag adımlarıyla kaydırılır. Her kayma için puan hesaplanır:

   `puan = beklenen yere düşen tag sayısı − 0,5 × (haritanın çevresinde beklenen ama boş kalan hücre sayısı)`

3. Harita 180° çevrilmiş haliyle de denenir (baş aşağı tarama). Çevrilmiş sonuç yalnızca düz halinden belirgin biçimde iyiyse kabul edilir.
4. En yüksek puanlı kayma seçilir. Her tag, hizalanmış konumunun `(u, v)` değerine göre bölgesini alır.

**Otomatik şablon seçimi (`locate`).** Ön ve sırt şablonu ayrı ayrı oturtulur; daha iyi uyan seçilir. Uyum eşiğin (0,5) altındaysa otomatik şablon uygulanmaz (örnek: yalnızca bağırsak taraması); şablon elle seçilebilir.

### 8.3 Arayüzdeki akış

- Bölgeler harita çıkarılırken **hesaplanmaz**. Harita tamamlanınca "Bölgeleri belirle" düğmesiyle bir kez belirlenir.
- Bölge tag (UID) bazında saklanır. Haritayı döndürmek ya da yeniden hesaplatmak bölgeleri değiştirmez.
- Yanlış düşen taglar seçilip "Bölgeyi düzelt" ile başka bölgeye alınır. "Yeniden belirle" elle düzeltmeleri siler.
- Özet satırı kaç tagın beklenen yerde olduğunu yazar; %85'in altındaysa uyarır.

---

## 9. Taglara yazma ve silme

### 9.1 Haritadan toplu işlem

1. **Seç.** Haritada tıklayarak, kutu çizerek, bölge düğmesiyle (`A1 12` gibi) ya da "Tümünü seç" ile.
2. **İşaretle.** "Bu veriyi yaz" (tag mor olur) ya da "Seçilenleri sil" (pembe olur). Bölge düğmesi veri kutusuna bölgenin adını önerir.
3. **Başlat.** Tarayıcı işaretli tagların üzerine tutulur.

Her tag için sırayla şunlar yapılır:

- Bellek okunur (`@D`).
- **Yazma:** Veri sığıyor mu kontrol edilir. Yalnızca mevcut içerikten farklı sayfalar yazılır (`@W`), ardından bellek yeniden okunup karşılaştırılır. Tag zaten aynı veriyi taşıyorsa hiçbir şey yazılmaz.
- **Silme:** Dolu sayfa varsa `@X` gönderilir.
- Tag uzaklaşır ya da hata olursa tag beklemede kalır; yeniden görülünce tekrar denenir.

Bekleyen işlem kalmayınca kendiliğinden durur.

**Veri biçimi.** Metin UTF-8 olarak baytlara çevrilir, 4 baytlık sayfalara bölünür, son sayfa `00` ile doldurulur. Hex olarak da girilebilir. Başlangıç sayfası varsayılan 4'tür.

**Renkler:**

| Renk | Anlamı |
|---|---|
| Mavi | İşlem yok |
| Turuncu | Az okunmuş: 3'ten az okuma (haritalamada) |
| Mor | Yazılacak |
| Pembe | Silinecek |
| Yeşil | Yazıldı ve doğrulandı |
| Kırmızı | Yazılamadı (veri sığmıyor) |

Silinen tag maviye döner.

### 9.2 Tek tag

"Tek tag" kutusu okuyucunun altındaki bir tag için bellek okuma, yazma ve silme sunar; her yazma ve silmeden önce eski ve yeni içeriği gösterip onay sorar. Toplu işlemde tag başına onay sorulmaz; "Başlat" onayın kendisidir.

### 9.3 Tag taşıma

Hesaplanan haritada bir iki tagın yeri elle düzeltilebilir: "Tag taşı" kipinde tag sürüklenir; boş hücreye bırakılırsa taşınır, başka tagın üzerine bırakılırsa ikisi yer değiştirir. Bu yalnızca çizim katmanıdır: harita hesabına ve ham veriye dokunmaz, bölgeleri değiştirmez. Taşımalar dosyaya kaydedilir; harita döndürülünce, dizilim ya da tag aralığı değişince ve yeni taramada silinir.

---

## 10. Kayıt dosyası (JSON)

"Haritayı kaydet" şunları yazar:

| Alan | İçerik |
|---|---|
| `scanner` | Okuyucu düzeni, aralıklar, okuma yarıçapı, tag aralığı |
| `view` | Haritanın ekrandaki açısı, dizilim tipi |
| `tags[]` | Her tag: numara, UID, konum, satır, sıra, okuma sayısı, bölge |
| `frames[]` | Ham tarama turları |
| `regions` | Şablon anahtarı, şablondan gelen bölgeler, elle düzeltmeler |
| `writePlan` | Taglara atanmış veriler ve yazılma durumu |
| `moves` | Elle taşınan taglar |

Dosya açılınca harita ham turlardan güncel algoritmayla **yeniden hesaplanır**; bölgeler, yazma planı ve taşımalar dosyadan aynen geri yüklenir. Ham turlar saklandığı için algoritma geliştikçe eski kayıtlar yeniden değerlendirilebilir.

---

## 11. Doğrulama

### 11.1 Gerçek yelek kayıtları

| Bölge | Tag | Sonuç |
|---|---|---|
| Bağırsak | 26 | 9 / 8 / 9. İki bağımsız kayıtta 26/26 aynı hücre; üç satırın altı ucu elle okunan UID'lerle doğrulandı |
| Göğüs | 155 | 12 satır. Üç ayrı kayıtta 155/155 aynı hücre |
| Ön (göğüs + bağırsak) | 181 | Tek parça; önceki kayıtlarla 181/181 aynı; dört köşe UID'si doğru yerde |
| Sırt | 185 | 15 satır, tek kayıt. Dört köşe UID'si doğru; taramanın ilk yarısıyla da 185/185 aynı |

### 11.2 Bölge şablonu

Aynı yeleğin kayıtlarından türetilen bozuk haritalarda, her tagın bölgesi tam haritadaki bölgesiyle karşılaştırıldı; hepsinde bütün taglar aynı bölgeyi aldı:

- Rastgele %10 ve %25 tag eksik
- Üst satır, üst iki satır, alt satır eksik
- Sol ya da sağ kenar sütunu, sol üst köşe eksik
- Baş aşağı taranmış harita
- Bağırsak bir satır yukarıda ya da aşağıda
- Yalnızca göğüs kaydı

### 11.3 Simülasyon testleri (`test/`)

`node test/<ad>.js` ile çalışır. 240 taglık petek düzende 240 tagın hepsi tek parça olarak bulunuyor ve komşuluk yönleri %98–99 doğru çıkıyor.

### 11.4 Doğrulanmayanlar

- **Gerçek tagda bellek okuma, yazma ve silme hiç denenmedi.** Sayfa tarafı yalnızca tarayıcıya enjekte edilen sahte kart cevaplarıyla, kart tarafı yalnızca derlenerek sınandı.
- Tagların tipi (NTAG213 varsayımı) ilk gerçek "Belleği oku" ile kesinleşecek.
- Steteskobun taglardan beklediği veri biçimi (hangi sayfa, hangi içerik) bilinmiyor.
- Bölge şablonu ikinci bir yelekte denenmedi; sınırlar çizimlerden gözle çıkarıldı.

---

## 12. Bilinen sınırlar

- **Tarayıcı döndürülmemeli.** Algoritma küçük dönmeleri tolere eder; hesaba katmaz.
- **Ara satırlar dikey bilgiye muhtaç.** Okuyucu sıraları arası (51 mm) tag satırları arasının yaklaşık iki katıdır. Yalnızca yatay geçişte ara satırın yeri veriden çıkmaz; "içeri katlama" varsayımına kalır. Dikey geçişler bunu veriyle çözer.
- **Okunmayan tag haritada yer almaz.** Kenardaki ölü tag ile "orada tag yok" ayırt edilemez.
- **Hesap süresi tag sayısıyla artar** ve bu sürede sayfa donar (181 tag, 3759 tur: yaklaşık 4,5 saniye).
- **Şablon tek yelek modeline göre.** Farklı beden ya da dizilişte referans yerleşim güncellenmelidir. Hizalama yalnızca düz ve 180° dönük haritayı dener; 90° dönük harita oturmaz.
- **Kart üstü harita dikdörtgen ızgara kullanır**; petek dizilimde yanlış gösterir.
- **Okuyucu başına yazma güvenilirliği ölçülmedi.** Bazı antenler okuyup yazmaya yetmeyebilir.

---

## 13. Kullanım özeti

**Derleme ve yükleme** (ESP-IDF 5.5):

```
idf.py build
idf.py -p COM7 flash monitor
```

Web sayfası bağlanmadan önce seri monitör kapatılmalıdır; port aynı anda tek programa açılır.

**Sayfa:** `web\HARITA-AC.bat` (Web Serial için Edge ya da Chrome gerekir).

**Bir yeleği tanımlama:**

1. Karta bağlan, taramayı başlat, yüzeyi tara (bölüm 7.5), taramayı bitir.
2. Haritayı yelekle karşılaştır (satır sayıları, köşe UID'leri) ve kaydet.
3. "Bölgeleri belirle"ye bas; gerekiyorsa tek tek tagların bölgesini düzelt.
4. Bölge düğmesiyle bölgeyi seç, veriyi yaz, "Bu veriyi yaz"a bas.
5. "Başlat"a bas ve tarayıcıyı o bölgenin üzerinden yavaşça geçir; taglar yeşile döner.
6. Diğer bölgeler için 4–5'i tekrarla, haritayı yeni adla kaydet.
