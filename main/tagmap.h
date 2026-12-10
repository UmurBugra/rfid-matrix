#pragma once

#include <stdbool.h>
#include <stdint.h>

/*
 * Kart üstü (ESP32) tag haritası: tarama turlarından tagların birbirine göre
 * yerini ("#3, #2 nolu tagin saginda") çıkarır ve seri monitöre yazar.
 *
 * Yöntem: okuyucuların tarayıcı üzerindeki yeri bilindiği için, bir turda
 * bilinen bir tag hangi okuyucuda görülüyorsa tarayıcının o anki konumu
 * bulunur; aynı turda görülen diğer taglar da okuyucularının yerine göre
 * haritaya yerleşir. Birim: okuyucu aralığı (1.0 = komşu iki okuyucu arası).
 *
 * Varsayım: tarayıcı döndürülmeden kaydırılır (üst kenarı hep aynı yöne
 * bakar). Dönmeye dayanıklı, hassas harita için web sayfası kullanılır.
 */

#define TAGMAP_UID_MAX   10
#define TAGMAP_MAX_TAGS  400

typedef struct {
    uint8_t reader;                 // 0 tabanlı okuyucu numarası
    uint8_t uid_len;
    uint8_t uid[TAGMAP_UID_MAX];
} tagmap_obs_t;

// cells[i] = {sütun, satır}: i. okuyucunun tarayıcı üzerindeki yeri (üstten
// bakınca, sol üst = {0,0}). Dizi çağrıdan sonra da geçerli kalmalıdır.
void tagmap_init(const uint8_t (*cells)[2], int reader_count);

// Haritayı siler (yeni yüzey taramaya başlarken).
void tagmap_reset(void);

// Bir tarama turunu işler. Tur öncekinden farklıysa monitöre canlı durum
// satırını ve varsa olayları (yeni tag, parçaların birleşmesi) yazar.
// Tur öncekiyle aynıysa hiçbir şey yapmaz ve false döner.
bool tagmap_frame(const tagmap_obs_t *obs, int n);

// Haritayı (ızgara + komşuluk listesi) yazar. force=false ise sadece son
// yazdırmadan beri yerleşim değiştiyse yazar.
void tagmap_print(bool force);

// Referans haritayı kilitler: ana parçadaki tagların konumu ve ızgara hücresi
// sabitlenir. Sonraki turlarda tarayıcının yeri bu taglara göre bulunur ve
// yeni taglar "aday" olur: yeri sabit taglardan bulunan turlarda ölçüm
// biriktirir, ölçümler tutarlıysa kendiliğinden sabitlenir (tekrar kilitlemek
// gerekmez). Tekrar çağrılırsa o anki adaylar da elle sabitlenir.
// tagmap_reset kilidi açar.
void tagmap_lock(void);

int tagmap_count(void);
