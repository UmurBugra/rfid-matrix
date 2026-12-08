#include <stdio.h>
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

        // Monitörden tuş (seri giriş bloklamaz; tuş yoksa EOF döner)
        int key = getchar();
        if (key == 'h' || key == 'H') {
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
