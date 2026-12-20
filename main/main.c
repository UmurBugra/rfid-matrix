#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "esp_timer.h"
#include "rc522.h"
#include "tagmap.h"

// Kart: ESP32-DevKitC V4 (WROOM-32D). Eski DevKit V1 yuvasındaki pedlerin yolları
// kesildi; aşağıdaki GPIO'lar kartın üstünden kabloyla PCB yollarına bağlıdır.
// Ortak SPI hattı (ESP32 VSPI)
#define PIN_MISO  GPIO_NUM_19
#define PIN_MOSI  GPIO_NUM_23
#define PIN_SCK   GPIO_NUM_18
#define PIN_RST   GPIO_NUM_22   // tüm okuyucularda ortak

// Her okuyucunun SDA pini. 3x3 tarayıcı (9 okuyucu), düzen (üstten bakınca):
//   [1] [2] [3]
//   [4] [5] [6]
//   [7] [8] [9]
// Düzen değişirse web sayfasındaki "Okuyucu düzeni" ayarından girilir;
// buradaki numaralar değişmez.
// Not: GPIO16/17 yalnızca PSRAM'siz modüllerde (ESP32-WROOM) boştur.
static const gpio_num_t CS_PINS[] = {
    GPIO_NUM_25,   // Okuyucu 1
    GPIO_NUM_26,   // Okuyucu 2
    GPIO_NUM_4,    // Okuyucu 3
    GPIO_NUM_21,   // Okuyucu 4
    GPIO_NUM_16,   // Okuyucu 5
    GPIO_NUM_17,   // Okuyucu 6
    GPIO_NUM_27,   // Okuyucu 7
    GPIO_NUM_32,   // Okuyucu 8
    GPIO_NUM_33,   // Okuyucu 9
};
#define READER_COUNT ((int)(sizeof(CS_PINS) / sizeof(CS_PINS[0])))

// Okuyucuların tarayıcı üzerindeki yeri: {sütun, satır}, üstten bakınca sol üst
// {0,0}. Monitördeki "saginda / altinda" haritası bu tabloya göre çıkarılır;
// okuyucuların fiziksel dizilişi yukarıdaki şemadan farklıysa burayı düzeltin.
static const uint8_t READER_CELL[][2] = {
    { 0, 0 }, { 1, 0 }, { 2, 0 },   // Okuyucu 1, 2, 3
    { 0, 1 }, { 1, 1 }, { 2, 1 },   // Okuyucu 4, 5, 6
    { 0, 2 }, { 1, 2 }, { 2, 2 },   // Okuyucu 7, 8, 9
};
_Static_assert(sizeof(READER_CELL) / sizeof(READER_CELL[0]) == sizeof(CS_PINS) / sizeof(CS_PINS[0]),
               "READER_CELL her okuyucu icin bir satir icermeli");

#define SPI_CLOCK_HZ        (1 * 1000 * 1000)
#define ANTENNA_SETTLE_MS   5   // anten açıldıktan sonra tagların enerjilenme süresi
#define MAX_TAGS_PER_READER 4   // bir okuyucunun bir turda okuyabileceği en fazla tag

static rc522_t readers[READER_COUNT];
static bool reader_ok[READER_COUNT];

/*
 * Seri protokol (web sayfası bu satırları okur, diğer satırları yok sayar):
 *
 *   @R,<okuyucu sayısı>,<her okuyucu için 1/0>      açılışta okuyucu durumu
 *   @F,<ms>,<o1>,<o2>,...,<oN>                       bir tarama turu
 *
 * <oX>: X. okuyucunun o turda gördüğü UID'ler (hex), ';' ile ayrılmış.
 * Örnek (4 okuyucu için; 9 okuyucuda 9 alan olur):
 *   @F,12345,04A1B2C3D4E5F6,,04112233445566;04AABBCCDDEEFF,
 * Hiçbir okuyucu tag görmüyorsa satır gönderilmez; sadece tag görülen
 * turlardan sonraki ilk boş tur bir kez gönderilir (tarama kesildi işareti).
 *
 * '@' ile başlamayan satırlar insan içindir (tagmap.c): okuyucuların o an
 * gördüğü taglar, yeni tagın diğerlerine göre yeri ve tarayıcı kaldırılınca
 * tag haritası. Monitörde tuşlar: h = haritayı yaz, k = o anki haritayı
 * referans olarak kilitle (sabit taglar artık oynamaz), s = haritayı sıfırla,
 * f = @F satırlarını aç/kapat (web sayfası için açık olmalı).
 *
 * Tag belleği (MIFARE Ultralight / NTAG21x). Web sayfası satır olarak gönderir:
 *
 *   @D,<okuyucu 1..N>,<uid>                    tagın belleğini oku
 *   @W,<okuyucu 1..N>,<uid>,<sayfa>,<8 hex>    bir sayfaya 4 bayt yaz
 *   @X,<okuyucu 1..N>,<uid>                    tüm kullanıcı sayfalarını sıfırla
 *
 * Cevaplar:
 *   @V,<okuyucu>,<uid>,<GET_VERSION 16 hex ya da ->,<toplam sayfa>,<son kullanıcı sayfası>
 *   @M,<okuyucu>,<uid>,<sayfa>,<32 hex>        o sayfadan başlayan 4 sayfa
 *   @D,ok,<okuyucu>,<uid>                      okuma bitti
 *   @W,ok,<okuyucu>,<uid>,<sayfa>,<8 hex>      yazıldı; değer tagdan geri okundu
 *   @X,ok,<okuyucu>,<uid>,<yazılan sayfa sayısı>   silindi; tagdan geri okunup doğrulandı
 *   @E,<D|W|X>,<mesaj>                         hata
 *
 * Yazma yalnızca kullanıcı sayfalarına (4..son kullanıcı sayfası) yapılır;
 * UID, kilit ve ayar sayfalarına yazılmaz.
 */
static void print_frame(int64_t ms, rc522_tag_t tags[][MAX_TAGS_PER_READER], const int *counts)
{
    printf("@F,%lld", ms);
    for (int r = 0; r < READER_COUNT; r++) {
        putchar(',');
        for (int k = 0; k < counts[r]; k++) {
            if (k) {
                putchar(';');
            }
            for (int b = 0; b < tags[r][k].uid_len; b++) {
                printf("%02X", tags[r][k].uid[b]);
            }
        }
    }
    putchar('\n');
}

// ---------------------------------------------------------------------
// Tag belleği komutları (@D / @W)
// ---------------------------------------------------------------------

static void print_hex(const uint8_t *p, int n)
{
    for (int i = 0; i < n; i++) {
        printf("%02X", p[i]);
    }
}

static int parse_hex(const char *s, uint8_t *out, int max)
{
    int n = 0;
    while (s[0] && s[1] && n < max) {
        unsigned v;
        if (sscanf(s, "%2x", &v) != 1) {
            return -1;
        }
        out[n++] = (uint8_t)v;
        s += 2;
    }
    return s[0] ? -1 : n;
}

// GET_VERSION cevabından bellek boyutu. Tanınmayan tag en küçük tip
// (Ultralight, 16 sayfa) sayılır ki ayar sayfalarına yazılmasın.
static void tag_size(const uint8_t *ver, bool has_ver, int *pages, int *last_user)
{
    *pages = 16;
    *last_user = 15;
    if (!has_ver) {
        return;
    }
    bool ntag = ver[2] == 0x04;
    switch (ver[6]) {
    case 0x0B: *pages = 20;  *last_user = 15;  break;                 // Ultralight EV1 48 bayt
    case 0x0E: *pages = 41;  *last_user = 35;  break;                 // Ultralight EV1 128 bayt
    case 0x0F: if (ntag) { *pages = 45;  *last_user = 39;  } break;   // NTAG213
    case 0x11: if (ntag) { *pages = 135; *last_user = 129; } break;   // NTAG215
    case 0x13: if (ntag) { *pages = 231; *last_user = 225; } break;   // NTAG216
    default: break;
    }
}

// Tagı seçer ve tipini öğrenir. Başarılıysa tag seçili durumda kalır.
static esp_err_t tag_open(rc522_t *dev, const uint8_t *uid, int uid_len,
                          uint8_t ver[8], bool *has_ver)
{
    esp_err_t e = ESP_ERR_NOT_FOUND;
    for (int i = 0; i < 3 && e != ESP_OK; i++) {
        e = rc522_select_uid(dev, uid, (uint8_t)uid_len);
    }
    if (e != ESP_OK) {
        return e;
    }
    *has_ver = rc522_ul_version(dev, ver) == ESP_OK;
    if (!*has_ver) {
        // Cevap vermeyen tag seçimden düşer; yeniden seç
        e = rc522_select_uid(dev, uid, (uint8_t)uid_len);
    }
    return e;
}

static esp_err_t read_retry(rc522_t *dev, const uint8_t *uid, int uid_len,
                            uint8_t page, uint8_t out[16])
{
    esp_err_t e = rc522_ul_read(dev, page, out);
    for (int i = 0; i < 2 && e != ESP_OK; i++) {
        if (rc522_select_uid(dev, uid, (uint8_t)uid_len) != ESP_OK) {
            continue;
        }
        e = rc522_ul_read(dev, page, out);
    }
    return e;
}

// Kullanıcı sayfalarını (4..last_user) okur. Dönen değer: ilk dolu sayfa,
// hepsi sıfırsa 0, okunamadıysa -1. zero_them doğruysa dolu sayfalara 00 yazar
// ve yazılan sayfa sayısını *written'a ekler.
static int user_pages_scan(rc522_t *dev, const uint8_t *uid, int uid_len,
                           int last_user, bool zero_them, int *written)
{
    static const uint8_t zero[4] = { 0 };
    int first_used = 0;
    for (int p = 4; p <= last_user; p += 4) {
        uint8_t buf[16];
        if (read_retry(dev, uid, uid_len, (uint8_t)p, buf) != ESP_OK) {
            return -1;
        }
        for (int k = 0; k < 4 && p + k <= last_user; k++) {
            if (memcmp(&buf[k * 4], zero, 4) == 0) {
                continue;
            }
            if (!first_used) {
                first_used = p + k;
            }
            if (!zero_them) {
                continue;
            }
            // Cevap kaçarsa tag seçimden düşer: yeniden seçip bir kez daha dene.
            // Sonuç her durumda ikinci geçişte tagdan okunarak doğrulanır.
            if (rc522_ul_write(dev, (uint8_t)(p + k), zero) != ESP_OK) {
                if (rc522_select_uid(dev, uid, (uint8_t)uid_len) == ESP_OK) {
                    rc522_ul_write(dev, (uint8_t)(p + k), zero);
                }
                if (rc522_select_uid(dev, uid, (uint8_t)uid_len) != ESP_OK) {
                    return -1;
                }
            }
            (*written)++;
        }
    }
    return first_used;
}

static void handle_command(char *line)
{
    char kind = line[1];
    char *f[5] = { 0 };
    int nf = 0;
    for (char *p = strtok(line, ","); p && nf < 5; p = strtok(NULL, ",")) {
        f[nf++] = p;
    }
    if ((kind != 'D' && kind != 'W' && kind != 'X') || line[2] != '\0' || nf < 3) {
        printf("@E,%c,komut anlasilmadi\n", kind == 'W' || kind == 'X' ? kind : 'D');
        return;
    }
    int r = atoi(f[1]) - 1;
    uint8_t uid[RC522_UID_MAX];
    int uid_len = parse_hex(f[2], uid, sizeof(uid));
    if (r < 0 || r >= READER_COUNT || !reader_ok[r] || uid_len < 4) {
        printf("@E,%c,okuyucu ya da UID gecersiz\n", kind);
        return;
    }
    rc522_t *dev = &readers[r];
    uint8_t ver[8] = { 0 };
    bool has_ver = false;
    int pages, last_user;

    rc522_antenna(dev, true);
    vTaskDelay(pdMS_TO_TICKS(ANTENNA_SETTLE_MS));

    if (tag_open(dev, uid, uid_len, ver, &has_ver) != ESP_OK) {
        printf("@E,%c,tag okuyucu %d alaninda bulunamadi\n", kind, r + 1);
        goto done;
    }
    tag_size(ver, has_ver, &pages, &last_user);

    if (kind == 'D') {
        printf("@V,%d,%s,", r + 1, f[2]);
        if (has_ver) {
            print_hex(ver, 8);
        } else {
            putchar('-');
        }
        printf(",%d,%d\n", pages, last_user);
        for (int p = 0; p < pages; p += 4) {
            uint8_t buf[16];
            if (read_retry(dev, uid, uid_len, (uint8_t)p, buf) != ESP_OK) {
                printf("@E,D,sayfa %d okunamadi (tag uzaklasti ya da sayfa sifreli)\n", p);
                goto done;
            }
            printf("@M,%d,%s,%d,", r + 1, f[2], p);
            print_hex(buf, 16);
            putchar('\n');
        }
        printf("@D,ok,%d,%s\n", r + 1, f[2]);
    } else if (kind == 'X') {
        int written = 0;
        if (user_pages_scan(dev, uid, uid_len, last_user, true, &written) < 0) {
            printf("@E,X,silme yarida kaldi (tag uzaklasti); %d sayfa silindi, yeniden deneyin\n", written);
            goto done;
        }
        int left = user_pages_scan(dev, uid, uid_len, last_user, false, &written);
        if (left != 0) {
            if (left < 0) {
                printf("@E,X,silme sonrasi tag okunamadi, yeniden deneyin\n");
            } else {
                printf("@E,X,sayfa %d silinemedi (kilitli ya da sifreli)\n", left);
            }
            goto done;
        }
        printf("@X,ok,%d,%s,%d\n", r + 1, f[2], written);
    } else {
        uint8_t data[4];
        int page = nf >= 5 ? atoi(f[3]) : -1;
        if (nf < 5 || parse_hex(f[4], data, 4) != 4) {
            printf("@E,W,veri 4 bayt (8 hex) olmali\n");
            goto done;
        }
        if (page < 4 || page > last_user) {
            printf("@E,W,sayfa %d yazilamaz (izinli: 4..%d)\n", page, last_user);
            goto done;
        }
        esp_err_t e = rc522_ul_write(dev, (uint8_t)page, data);
        uint8_t buf[16];
        // Yazma cevabı kaçmış olabilir: sonucu her durumda tagdan geri oku
        if (rc522_select_uid(dev, uid, (uint8_t)uid_len) != ESP_OK ||
            read_retry(dev, uid, uid_len, (uint8_t)page, buf) != ESP_OK) {
            printf("@E,W,sayfa %d yazildiktan sonra geri okunamadi (%s)\n", page,
                   e == ESP_OK ? "tag kabul etti" : "tag cevap vermedi");
            goto done;
        }
        if (memcmp(buf, data, 4) != 0) {
            printf("@E,W,sayfa %d yazilamadi (%s), tagdaki deger: ", page,
                   e == ESP_ERR_INVALID_RESPONSE ? "tag reddetti: kilitli ya da sifreli" : "cevap yok");
            print_hex(buf, 4);
            putchar('\n');
            goto done;
        }
        printf("@W,ok,%d,%s,%d,", r + 1, f[2], page);
        print_hex(buf, 4);
        putchar('\n');
    }

done:
    rc522_antenna(dev, false);
}

void app_main(void)
{
    rc522_bus_config_t bus = {
        .host = SPI3_HOST,
        .miso = PIN_MISO,
        .mosi = PIN_MOSI,
        .sck = PIN_SCK,
        .rst = PIN_RST,
        .clock_hz = SPI_CLOCK_HZ,
    };
    ESP_ERROR_CHECK(rc522_bus_init(&bus, CS_PINS, READER_COUNT, readers));

    int active = 0;
    for (int i = 0; i < READER_COUNT; i++) {
        esp_err_t e = rc522_init(&readers[i]);
        uint8_t ver = rc522_version(&readers[i]);
        reader_ok[i] = (e == ESP_OK);
        active += reader_ok[i];
        printf("Okuyucu %d (SDA GPIO%d): VersionReg 0x%02X -> %s\n",
               i + 1, CS_PINS[i], ver,
               reader_ok[i] ? "bulundu" : "CEVAP YOK, kablolari kontrol edin!");
    }
    printf("@R,%d,", READER_COUNT);
    for (int i = 0; i < READER_COUNT; i++) {
        putchar(reader_ok[i] ? '1' : '0');
    }
    printf("\n%d/%d okuyucu aktif. Tarama basladi.\n", active, READER_COUNT);
    printf("Tuslar: h = haritayi yaz, k = haritayi referans olarak kilitle, s = sifirla, f = @F satirlarini ac/kapat\n");

    tagmap_init(READER_CELL, READER_COUNT);

    static rc522_tag_t tags[READER_COUNT][MAX_TAGS_PER_READER];
    static tagmap_obs_t obs[READER_COUNT * MAX_TAGS_PER_READER];
    int counts[READER_COUNT];
    bool raw_frames = true;
    static char cmd[64];
    int cmd_len = 0;
    bool last_had_tags = false;
    int64_t last_status_ms = 0;

    while (true) {
        int64_t ms = esp_timer_get_time() / 1000;
        int total = 0;

        for (int r = 0; r < READER_COUNT; r++) {
            counts[r] = 0;
            if (!reader_ok[r]) {
                continue;
            }
            rc522_antenna(&readers[r], true);
            vTaskDelay(pdMS_TO_TICKS(ANTENNA_SETTLE_MS));
            counts[r] = rc522_scan(&readers[r], tags[r], MAX_TAGS_PER_READER);
            rc522_antenna(&readers[r], false);
            total += counts[r];
        }

        if (raw_frames && (total > 0 || last_had_tags)) {
            print_frame(ms, tags, counts);
        }

        // Monitör haritası: turu işle, tarayıcı kaldırılınca haritayı yaz
        int n_obs = 0;
        for (int r = 0; r < READER_COUNT; r++) {
            for (int k = 0; k < counts[r]; k++) {
                obs[n_obs].reader = (uint8_t)r;
                obs[n_obs].uid_len = tags[r][k].uid_len;
                memcpy(obs[n_obs].uid, tags[r][k].uid, tags[r][k].uid_len);
                n_obs++;
            }
        }
        tagmap_frame(obs, n_obs);
        if (total == 0 && last_had_tags) {
            tagmap_print(false);
        }
        last_had_tags = total > 0;

        // Monitörden tuş ya da web sayfasından '@' ile başlayan komut satırı
        // (seri giriş bloklamaz; veri yoksa EOF döner)
        for (int key = getchar(); key != EOF; key = getchar()) {
            if (cmd_len > 0 || key == '@') {
                if (key == '\n' || key == '\r') {
                    cmd[cmd_len] = '\0';
                    cmd_len = 0;
                    handle_command(cmd);
                } else if (cmd_len < (int)sizeof(cmd) - 1) {
                    cmd[cmd_len++] = (char)key;
                } else {
                    cmd_len = 0;               // fazla uzun satır: at
                }
            } else if (key == 'h' || key == 'H') {
                tagmap_print(true);
            } else if (key == 'k' || key == 'K') {
                tagmap_lock();
            } else if (key == 's' || key == 'S') {
                tagmap_reset();
                printf("Harita sifirlandi.\n");
            } else if (key == 'f' || key == 'F') {
                raw_frames = !raw_frames;
                printf("@F satirlari %s.\n", raw_frames ? "acik" : "kapali");
            }
        }

        // Web sayfası sonradan bağlanırsa okuyucu durumunu görebilsin
        if (ms - last_status_ms > 2000) {
            last_status_ms = ms;
            printf("@R,%d,", READER_COUNT);
            for (int i = 0; i < READER_COUNT; i++) {
                putchar(reader_ok[i] ? '1' : '0');
            }
            putchar('\n');
        }

        vTaskDelay(pdMS_TO_TICKS(1));
    }
}
