#include "tagmap.h"

#include <math.h>
#include <stdio.h>
#include <string.h>

#define MAX_FRAME_OBS  48      // bir turdaki en fazla (okuyucu, tag) gözlemi
#define GAIN_CAP       30      // konum ortalamasında bir tagın en fazla "hafızası" (tur)
#define SAME_SPOT      0.35f   // bundan yakın iki tag "aynı yerde" sayılır (okuyucu aralığı)
#define MIN_CELL       0.3f    // ızgara hücresi okuyucu aralığının bu kadarından küçük olamaz

// Otomatik sabitleme (referans kilitlendikten sonra): aday tagın konumu, yeri
// sabit taglardan bulunan turlardaki ölçümlerden biriktirilir.
#define FIX_SAMPLES    8       // bir aday için saklanan son ölçüm sayısı
#define FIX_MIN        6       // sabitlemek için gereken en az ölçüm
#define FIX_AGREE      5       // bunlardan kaçı birbirini tutmalı
#define FIX_TOL        0.8f    // "tutuyor": ortancaya bu kadar yakın (okuyucu aralığı)
#define REJECT_DIST    0.8f    // sabit taglar turda bundan fazla çelişiyorsa tur atılır

typedef struct {
    uint8_t uid[TAGMAP_UID_MAX];
    uint8_t uid_len;
    uint8_t fcnt;        // bu turda kaç okuyucu gördü (geçici)
    uint16_t island;     // bağlı parça numarası
    uint16_t n;          // konum ortalamasına giren tur sayısı
    uint16_t obs;        // toplam okuma (farklı tur) sayısı
    int16_t row, col;    // ızgaradaki yeri (1 tabanlı), layout_island doldurur
    bool fixed;          // referans haritada: konumu ve hücresi artık değişmez
    uint8_t scnt, spos;  // aday ölçümleri: sayısı ve halkadaki sıradaki yer
    int16_t cx, cy;      // referans ızgaradaki (kilitlenmiş) hücresi
    float x, y;          // konum tahmini (x sağa, y aşağı)
    float fx, fy;        // bu turdaki konum tahminlerinin toplamı (geçici)
} tag_t;

typedef struct {
    uint8_t reader;
    int16_t tag;
} seen_t;

static tag_t s_tags[TAGMAP_MAX_TAGS];
static int s_count;
static uint16_t s_next_island;
static bool s_full_warned;
static uint32_t s_printed_sig;

// Referans (kilitli) harita: tagmap_lock ile alınır. Sabit tagların konumu ve
// hücresi değişmez; tarayıcının yeri onlara göre bulunur, yeni taglar onların
// arasına yerleşir. Izgara ölçüsü de kilitlenir ki hücreler kaymasın.
static bool s_locked;
static uint16_t s_base_island;
static float s_base_cell_x, s_base_cell_y, s_base_ph_x, s_base_ph_y;
static float s_last_cell_x, s_last_cell_y, s_last_ph_x, s_last_ph_y;   // son layout_island
static float s_sx[TAGMAP_MAX_TAGS][FIX_SAMPLES], s_sy[TAGMAP_MAX_TAGS][FIX_SAMPLES];   // aday ölçümleri

static const uint8_t (*s_cells)[2];
static int s_readers, s_cols, s_rows;

static seen_t s_prev[MAX_FRAME_OBS], s_cur[MAX_FRAME_OBS];
static int s_prev_n;

// Izgara yerleşimi için çalışma alanı (ana görevin yığını küçük: hepsi statik)
static int16_t s_idx[TAGMAP_MAX_TAGS];     // parçadaki tagların numaraları
static int16_t s_ord[TAGMAP_MAX_TAGS];     // sıralama
static int16_t s_gx[TAGMAP_MAX_TAGS], s_gy[TAGMAP_MAX_TAGS];
static int16_t s_ux[TAGMAP_MAX_TAGS], s_uy[TAGMAP_MAX_TAGS];
static float s_all[TAGMAP_MAX_TAGS], s_dx[TAGMAP_MAX_TAGS], s_dy[TAGMAP_MAX_TAGS];
static uint16_t s_isl_id[TAGMAP_MAX_TAGS];
static int16_t s_isl_n[TAGMAP_MAX_TAGS];
static int16_t s_isl_rows[TAGMAP_MAX_TAGS], s_isl_cols[TAGMAP_MAX_TAGS];

void tagmap_init(const uint8_t (*cells)[2], int reader_count)
{
    s_cells = cells;
    s_readers = reader_count;
    s_cols = s_rows = 1;
    for (int i = 0; i < reader_count; i++) {
        if (cells[i][0] + 1 > s_cols) {
            s_cols = cells[i][0] + 1;
        }
        if (cells[i][1] + 1 > s_rows) {
            s_rows = cells[i][1] + 1;
        }
    }
    tagmap_reset();
}

void tagmap_reset(void)
{
    s_count = 0;
    s_next_island = 0;
    s_prev_n = 0;
    s_full_warned = false;
    s_printed_sig = 0;
    s_locked = false;
}

int tagmap_count(void)
{
    return s_count;
}

static void print_uid(const tag_t *t)
{
    for (int b = 0; b < t->uid_len; b++) {
        printf("%02X", t->uid[b]);
    }
}

// UID'nin tag numarasını döner; yoksa ekler. Tablo doluysa -1.
static int find_or_add(const uint8_t *uid, uint8_t len)
{
    for (int i = 0; i < s_count; i++) {
        if (s_tags[i].uid_len == len && memcmp(s_tags[i].uid, uid, len) == 0) {
            return i;
        }
    }
    if (len == 0 || len > TAGMAP_UID_MAX) {
        return -1;
    }
    if (s_count >= TAGMAP_MAX_TAGS) {
        if (!s_full_warned) {
            s_full_warned = true;
            printf("  ! Harita dolu (%d tag): yeni taglar yok sayiliyor.\n", TAGMAP_MAX_TAGS);
        }
        return -1;
    }
    tag_t *t = &s_tags[s_count];
    memset(t, 0, sizeof(*t));
    memcpy(t->uid, uid, len);
    t->uid_len = len;
    return s_count++;
}

// Okuyucunun tarayıcı üzerindeki yeri, okunur adla
static const char *reader_pos_name(int r)
{
    static const char *const names[3][3] = {
        { "sol ust", "ust", "sag ust" },
        { "sol", "orta", "sag" },
        { "sol alt", "alt", "sag alt" },
    };
    int c2 = 2 * s_cells[r][0], r2 = 2 * s_cells[r][1];
    int ci = c2 < s_cols - 1 ? 0 : (c2 > s_cols - 1 ? 2 : 1);
    int ri = r2 < s_rows - 1 ? 0 : (r2 > s_rows - 1 ? 2 : 1);
    return names[ri][ci];
}

// (dx, dy) kadar ötedeki tagın yönü; çok yakınsa NULL
static const char *direction(float dx, float dy)
{
    float ax = fabsf(dx), ay = fabsf(dy);
    if (sqrtf(dx * dx + dy * dy) < SAME_SPOT) {
        return NULL;
    }
    if (ax > 2.4f * ay) {
        return dx > 0 ? "saginda" : "solunda";
    }
    if (ay > 2.4f * ax) {
        return dy > 0 ? "altinda" : "ustunde";
    }
    if (dx > 0) {
        return dy > 0 ? "sag altinda" : "sag ustunde";
    }
    return dy > 0 ? "sol altinda" : "sol ustunde";
}

// "#3 [UID]: #2 nolu tagin saginda" (kendi parçasındaki en yakın taga göre)
static void print_relation(int ti)
{
    const tag_t *t = &s_tags[ti];
    int best = -1;
    float bd = 0;
    for (int j = 0; j < s_count; j++) {
        if (j == ti || s_tags[j].island != t->island) {
            continue;
        }
        float dx = s_tags[j].x - t->x, dy = s_tags[j].y - t->y;
        float d = dx * dx + dy * dy;
        if (best < 0 || d < bd) {
            bd = d;
            best = j;
        }
    }
    printf("#%d [", ti + 1);
    print_uid(t);
    printf("]: ");
    if (best < 0) {
        printf("%s\n", s_count == 1 ? "ilk tag (referans noktasi)"
                                    : "yeri henuz bilinmiyor (bilinen bir tagla ayni anda okunmadi)");
        return;
    }
    const char *dir = direction(t->x - s_tags[best].x, t->y - s_tags[best].y);
    if (dir) {
        printf("#%d nolu tagin %s\n", best + 1, dir);
    } else {
        printf("#%d nolu tagla ayni yerde\n", best + 1);
    }
}

static float median_of(const float *v, int n)
{
    float a[FIX_SAMPLES];
    memcpy(a, v, sizeof(float) * n);
    for (int i = 1; i < n; i++) {
        float x = a[i];
        int j = i - 1;
        for (; j >= 0 && a[j] > x; j--) {
            a[j + 1] = a[j];
        }
        a[j + 1] = x;
    }
    return a[n / 2];
}

// Sabitlenen tagı kilitli ızgarada en yakın boş hücreye oturtur
static void assign_fixed_cell(tag_t *t)
{
    float gx = (t->x - s_base_ph_x) / s_base_cell_x, gy = (t->y - s_base_ph_y) / s_base_cell_y;
    int rx = (int)lroundf(gx), ry = (int)lroundf(gy);
    bool found = false;
    float bd = 0;
    for (int ring = 0; !found || ring <= 2; ring++) {
        for (int yy = ry - ring; yy <= ry + ring; yy++) {
            for (int xx = rx - ring; xx <= rx + ring; xx++) {
                int ax = xx > rx ? xx - rx : rx - xx, ay = yy > ry ? yy - ry : ry - yy;
                if ((ax > ay ? ax : ay) != ring) {
                    continue;
                }
                bool used = false;
                for (int j = 0; j < s_count && !used; j++) {
                    used = s_tags[j].fixed && s_tags[j].cx == xx && s_tags[j].cy == yy;
                }
                float d = (xx - gx) * (xx - gx) + (yy - gy) * (yy - gy);
                if (!used && (!found || d < bd)) {
                    found = true;
                    bd = d;
                    t->cx = (int16_t)xx;
                    t->cy = (int16_t)yy;
                }
            }
        }
    }
    t->fixed = true;
}

// Adaya güvenilir bir ölçüm ekler; konumunu tutarlı ölçümlerin ortalaması yapar.
// Yeterince tutarlı ölçüm biriktiyse tagı sabitler ve true döner.
static bool add_sample(int ti, float ex, float ey)
{
    tag_t *t = &s_tags[ti];
    s_sx[ti][t->spos] = ex;
    s_sy[ti][t->spos] = ey;
    t->spos = (uint8_t)((t->spos + 1) % FIX_SAMPLES);
    if (t->scnt < FIX_SAMPLES) {
        t->scnt++;
    }
    float mx = median_of(s_sx[ti], t->scnt), my = median_of(s_sy[ti], t->scnt);
    float ax = 0, ay = 0;
    int agree = 0;
    for (int k = 0; k < t->scnt; k++) {
        if (fabsf(s_sx[ti][k] - mx) <= FIX_TOL && fabsf(s_sy[ti][k] - my) <= FIX_TOL) {
            ax += s_sx[ti][k];
            ay += s_sy[ti][k];
            agree++;
        }
    }
    t->x = ax / agree;                 // ortancanın kendisi her zaman tutar: agree >= 1
    t->y = ay / agree;
    if (t->scnt >= FIX_MIN && agree >= FIX_AGREE) {
        assign_fixed_cell(t);
        return true;
    }
    return false;
}

bool tagmap_frame(const tagmap_obs_t *obs, int n)
{
    // 1) UID'leri tag numarasına çevir
    int first_new = s_count;
    int cn = 0;
    bool ignored = false;          // harita dolu olduğu için alınamayan tag var
    for (int i = 0; i < n && cn < MAX_FRAME_OBS; i++) {
        if (obs[i].reader >= s_readers) {
            continue;
        }
        int ti = find_or_add(obs[i].uid, obs[i].uid_len);
        if (ti < 0) {
            ignored = true;
            continue;
        }
        bool dup = false;
        for (int k = 0; k < cn; k++) {
            if (s_cur[k].reader == obs[i].reader && s_cur[k].tag == ti) {
                dup = true;
                break;
            }
        }
        if (!dup) {
            s_cur[cn].reader = obs[i].reader;
            s_cur[cn].tag = (int16_t)ti;
            cn++;
        }
    }

    // 2) Önceki turla aynıysa yeni bilgi yok. (Tarayıcı dururken aynı turun
    //    tekrar tekrar işlenmesi ortalamayı o ana kilitlerdi.)
    if (cn == s_prev_n) {
        bool same = true;
        for (int i = 0; i < cn && same; i++) {
            same = false;
            for (int k = 0; k < s_prev_n; k++) {
                if (s_prev[k].reader == s_cur[i].reader && s_prev[k].tag == s_cur[i].tag) {
                    same = true;
                    break;
                }
            }
        }
        if (same) {
            return false;
        }
    }
    memcpy(s_prev, s_cur, sizeof(seen_t) * cn);
    s_prev_n = cn;
    if (cn == 0) {
        printf("Tarayici > %s\n", ignored ? "haritada olmayan tag (harita dolu)" : "tag yok");
        return true;
    }

    // 3) Çapa parça: bu turda en çok gözlemi olan bilinen parça.
    //    Referans harita varsa ve bu turda ondan tag görülüyorsa çapa odur;
    //    sabit tag görülüyorsa tarayıcının yeri yalnızca sabit taglardan bulunur.
    int best_cnt = 0;
    uint16_t anchor = 0;
    bool only_fixed = false;
    if (s_locked) {
        int in_base = 0, in_fixed = 0;
        for (int i = 0; i < cn; i++) {
            const tag_t *t = &s_tags[s_cur[i].tag];
            if (s_cur[i].tag < first_new && t->island == s_base_island) {
                in_base++;
                in_fixed += t->fixed;
            }
        }
        if (in_base) {
            anchor = s_base_island;
            only_fixed = in_fixed > 0;
            best_cnt = only_fixed ? in_fixed : in_base;
        }
    }
    for (int i = 0; i < cn && !(s_locked && best_cnt); i++) {
        if (s_cur[i].tag >= first_new) {
            continue;
        }
        uint16_t isl = s_tags[s_cur[i].tag].island;
        int c = 0;
        for (int k = 0; k < cn; k++) {
            if (s_cur[k].tag < first_new && s_tags[s_cur[k].tag].island == isl) {
                c++;
            }
        }
        if (c > best_cnt || (c == best_cnt && isl < anchor)) {
            best_cnt = c;
            anchor = isl;
        }
    }

    // Tarayıcının (sol üst okuyucusunun) haritadaki konumu
    float tx = 0, ty = 0;
    if (best_cnt == 0) {
        anchor = s_next_island++;      // bilinen tag yok: yeni, bağımsız parça
    } else {
        for (int i = 0; i < cn; i++) {
            const tag_t *t = &s_tags[s_cur[i].tag];
            if (s_cur[i].tag < first_new && t->island == anchor && (t->fixed || !only_fixed)) {
                tx += t->x - s_cells[s_cur[i].reader][0];
                ty += t->y - s_cells[s_cur[i].reader][1];
            }
        }
        tx /= best_cnt;
        ty /= best_cnt;
    }

    // Yeri sabit taglardan bulunan tur "güvenilir"dir; ama sabit taglar kendi
    // aralarında çelişiyorsa (tarayıcı dönmüş ya da yanlış okuyucu okumuş) atılır.
    bool trusted = only_fixed, reject = false;
    for (int i = 0; i < cn && only_fixed; i++) {
        const tag_t *t = &s_tags[s_cur[i].tag];
        if (s_cur[i].tag < first_new && t->island == anchor && t->fixed) {
            float dx = tx + s_cells[s_cur[i].reader][0] - t->x, dy = ty + s_cells[s_cur[i].reader][1] - t->y;
            if (fabsf(dx) > REJECT_DIST || fabsf(dy) > REJECT_DIST) {
                reject = true;
            }
        }
    }

    // 4) Aynı turda başka parçadan tag varsa o parçayı kaydırıp çapaya kat
    int16_t merged[4];
    int merged_n = 0;
    for (int i = 0; i < cn && !reject; i++) {
        if (s_cur[i].tag >= first_new || s_tags[s_cur[i].tag].island == anchor) {
            continue;
        }
        uint16_t isl = s_tags[s_cur[i].tag].island;
        float dx = 0, dy = 0;
        int c = 0;
        for (int k = 0; k < cn; k++) {
            const tag_t *t = &s_tags[s_cur[k].tag];
            if (s_cur[k].tag < first_new && t->island == isl) {
                dx += tx + s_cells[s_cur[k].reader][0] - t->x;
                dy += ty + s_cells[s_cur[k].reader][1] - t->y;
                c++;
            }
        }
        dx /= c;
        dy /= c;
        for (int j = 0; j < first_new; j++) {
            if (s_tags[j].island == isl) {
                s_tags[j].x += dx;
                s_tags[j].y += dy;
                s_tags[j].island = anchor;
            }
        }
        if (merged_n < 4) {
            merged[merged_n++] = s_cur[i].tag;
        }
    }

    // 5) Her tagın bu turdaki konum tahmini = tarayıcı konumu + okuyucunun yeri.
    //    Referans kilitliyken: güvenilir turda aday ölçüm biriktirir ve yeterince
    //    tutarlıysa kendiliğinden sabitlenir; güvenilir olmayan turda yalnızca
    //    henüz hiç ölçümü olmayan adayın geçici konumu güncellenir.
    int16_t fixed_now[8];
    int fixed_n = 0;
    for (int i = 0; i < cn; i++) {
        tag_t *t = &s_tags[s_cur[i].tag];
        t->fx += tx + s_cells[s_cur[i].reader][0];
        t->fy += ty + s_cells[s_cur[i].reader][1];
        t->fcnt++;
    }
    for (int i = 0; i < cn; i++) {
        tag_t *t = &s_tags[s_cur[i].tag];
        if (!t->fcnt) {
            continue;                  // birden fazla okuyucu gördüyse zaten işlendi
        }
        float ex = t->fx / t->fcnt, ey = t->fy / t->fcnt;
        bool is_new = s_cur[i].tag >= first_new;
        if (is_new) {
            t->x = ex;
            t->y = ey;
            t->island = anchor;
            t->n = 1;
        }
        if (t->fixed || (reject && !is_new) || t->island != anchor) {
            // sabit tag oynamaz; atılan tur adayları etkilemez
        } else if (trusted && !reject) {
            if (add_sample(s_cur[i].tag, ex, ey) && fixed_n < 8) {
                fixed_now[fixed_n++] = s_cur[i].tag;
            }
        } else if (!is_new && t->scnt == 0) {
            float gain = 1.0f / ((t->n < GAIN_CAP ? t->n : GAIN_CAP) + 1);
            t->x += gain * (ex - t->x);
            t->y += gain * (ey - t->y);
            if (t->n < UINT16_MAX) {
                t->n++;
            }
        }
        if (t->obs < UINT16_MAX) {
            t->obs++;
        }
        t->fcnt = 0;
        t->fx = t->fy = 0;
    }

    // Canlı durum: hangi okuyucu hangi tagı görüyor
    printf("Tarayici >");
    bool first = true;
    for (int r = 0; r < s_readers; r++) {
        bool any = false;
        for (int i = 0; i < cn; i++) {
            if (s_cur[i].reader != r) {
                continue;
            }
            if (!any) {
                printf("%s %s(O%d):", first ? "" : " |", reader_pos_name(r), r + 1);
                any = true;
                first = false;
            }
            printf(" #%d", s_cur[i].tag + 1);
        }
    }
    putchar('\n');

    // Olaylar
    for (int j = first_new; j < s_count; j++) {
        printf("  + Yeni tag ");
        print_relation(j);
    }
    for (int m = 0; m < merged_n; m++) {
        printf("  * Ayri parcalar birlesti: ");
        print_relation(merged[m]);
    }
    for (int m = 0; m < fixed_n; m++) {
        printf("  = Sabitlendi ");
        print_relation(fixed_now[m]);
    }
    return true;
}

// ---------------------------------------------------------------------------
// Izgara: konum tahminlerini üst üste binmeyen (satır, sütun) hücrelerine oturtur
// ---------------------------------------------------------------------------

static void sort_floats(float *a, int n)
{
    for (int i = 1; i < n; i++) {
        float v = a[i];
        int j = i - 1;
        for (; j >= 0 && a[j] > v; j--) {
            a[j + 1] = a[j];
        }
        a[j + 1] = v;
    }
}

// a[] sıralanır; f. çeyreklik (boşsa 0)
static float quantile(float *a, int n, float f)
{
    if (n == 0) {
        return 0;
    }
    sort_floats(a, n);
    return a[(int)(n * f)];
}

// Hücre sınırları tagların üstüne denk gelmesin diye en uygun kaydırma
static float grid_phase(int n, float cell, bool use_y)
{
    float sc = 0, ss = 0;
    for (int a = 0; a < n; a++) {
        const tag_t *t = &s_tags[s_idx[a]];
        float ang = 6.2831853f * (use_y ? t->y : t->x) / cell;
        sc += cosf(ang);
        ss += sinf(ang);
    }
    return atan2f(ss, sc) / 6.2831853f * cell;
}

// Sıralı benzersiz değerler içindeki sırayı (1 tabanlı) döner
static int rank_of(const int16_t *u, int nu, int16_t v)
{
    for (int i = 0; i < nu; i++) {
        if (u[i] == v) {
            return i + 1;
        }
    }
    return 1;
}

static int sort_unique(int16_t *u, int n)
{
    for (int i = 1; i < n; i++) {
        int16_t v = u[i];
        int j = i - 1;
        for (; j >= 0 && u[j] > v; j--) {
            u[j + 1] = u[j];
        }
        u[j + 1] = v;
    }
    int nu = 0;
    for (int i = 0; i < n; i++) {
        if (nu == 0 || u[nu - 1] != u[i]) {
            u[nu++] = u[i];
        }
    }
    return nu;
}

// Izgaraya yerleşme sırası: a, b'den önce mi?
static bool place_before(const tag_t *a, const tag_t *b)
{
    if (a->fixed != b->fixed) {
        return a->fixed;
    }
    return a->obs > b->obs;
}

// Parçadaki tagların row/col alanlarını doldurur
static void layout_island(uint16_t id, int *rows, int *cols)
{
    int n = 0;
    for (int i = 0; i < s_count; i++) {
        if (s_tags[i].island == id) {
            s_idx[n++] = (int16_t)i;
        }
    }
    bool frozen = s_locked && id == s_base_island;

    // Hücre boyutu: en yakın komşu mesafelerinden (yatay ve dikey ayrı)
    int nx = 0, ny = 0;
    for (int a = 0; a < n; a++) {
        const tag_t *p = &s_tags[s_idx[a]];
        float bd = 0, bdx = 0, bdy = 0;
        bool have = false;
        for (int b = 0; b < n; b++) {
            if (a == b) {
                continue;
            }
            float dx = fabsf(p->x - s_tags[s_idx[b]].x), dy = fabsf(p->y - s_tags[s_idx[b]].y);
            float d = sqrtf(dx * dx + dy * dy);
            if (!have || d < bd) {
                have = true;
                bd = d;
                bdx = dx;
                bdy = dy;
            }
        }
        s_all[a] = bd;
        if (bdx >= bdy) {
            s_dx[nx++] = bdx;
        } else {
            s_dy[ny++] = bdy;
        }
    }
    float typical = quantile(s_all, n, 0.6f);
    if (typical <= 0) {
        typical = 1;
    }
    // Hep birlikte okunan (çakışık) taglar çok küçük mesafe verir; onları sayma
    int k = 0;
    for (int i = 0; i < nx; i++) {
        if (s_dx[i] > 0.4f * typical) {
            s_dx[k++] = s_dx[i];
        }
    }
    float cell_x = quantile(s_dx, k, 0.25f);
    k = 0;
    for (int i = 0; i < ny; i++) {
        if (s_dy[i] > 0.4f * typical) {
            s_dy[k++] = s_dy[i];
        }
    }
    float cell_y = quantile(s_dy, k, 0.25f);
    if (cell_x <= 0) {
        cell_x = typical;
    }
    if (cell_y <= 0) {
        cell_y = typical;
    }
    if (cell_x < MIN_CELL) {
        cell_x = MIN_CELL;
    }
    if (cell_y < MIN_CELL) {
        cell_y = MIN_CELL;
    }
    float ph_x = grid_phase(n, cell_x, false), ph_y = grid_phase(n, cell_y, true);
    if (frozen) {
        cell_x = s_base_cell_x;
        cell_y = s_base_cell_y;
        ph_x = s_base_ph_x;
        ph_y = s_base_ph_y;
    }
    s_last_cell_x = cell_x;
    s_last_cell_y = cell_y;
    s_last_ph_x = ph_x;
    s_last_ph_y = ph_y;

    // Önce sabit taglar (kilitli hücrelerine), sonra çok okunmuş (güvenilir) olanlar
    for (int a = 0; a < n; a++) {
        s_ord[a] = (int16_t)a;
    }
    for (int i = 1; i < n; i++) {
        int16_t v = s_ord[i];
        int j = i - 1;
        for (; j >= 0 && place_before(&s_tags[s_idx[v]], &s_tags[s_idx[s_ord[j]]]); j--) {
            s_ord[j + 1] = s_ord[j];
        }
        s_ord[j + 1] = v;
    }
    for (int o = 0; o < n; o++) {
        int a = s_ord[o];
        const tag_t *p = &s_tags[s_idx[a]];
        float gx = (p->x - ph_x) / cell_x, gy = (p->y - ph_y) / cell_y;
        int rx = (int)lroundf(gx), ry = (int)lroundf(gy);
        bool found = false;
        float bd = 0;
        int bx = rx, by = ry;
        bool keep = frozen && p->fixed;    // sabit tag kilitli hücresinde kalır
        if (keep) {
            bx = p->cx;
            by = p->cy;
        }
        for (int ring = 0; !keep && (!found || ring <= 2); ring++) {
            for (int yy = ry - ring; yy <= ry + ring; yy++) {
                for (int xx = rx - ring; xx <= rx + ring; xx++) {
                    int ax = xx > rx ? xx - rx : rx - xx, ay = yy > ry ? yy - ry : ry - yy;
                    if ((ax > ay ? ax : ay) != ring) {
                        continue;
                    }
                    bool used = false;
                    for (int q = 0; q < o; q++) {
                        if (s_gx[s_ord[q]] == xx && s_gy[s_ord[q]] == yy) {
                            used = true;
                            break;
                        }
                    }
                    if (used) {
                        continue;
                    }
                    float d = (xx - gx) * (xx - gx) + (yy - gy) * (yy - gy);
                    if (!found || d < bd) {
                        found = true;
                        bd = d;
                        bx = xx;
                        by = yy;
                    }
                }
            }
        }
        s_gx[a] = (int16_t)bx;
        s_gy[a] = (int16_t)by;
    }

    // Tamamen boş satır/sütunları at
    memcpy(s_ux, s_gx, sizeof(int16_t) * n);
    memcpy(s_uy, s_gy, sizeof(int16_t) * n);
    int ncol = sort_unique(s_ux, n), nrow = sort_unique(s_uy, n);
    for (int a = 0; a < n; a++) {
        s_tags[s_idx[a]].col = (int16_t)rank_of(s_ux, ncol, s_gx[a]);
        s_tags[s_idx[a]].row = (int16_t)rank_of(s_uy, nrow, s_gy[a]);
    }
    *rows = nrow;
    *cols = ncol;
}

// Verilen yöndeki en yakın komşu: aynı satırda (dc=±1) ya da aynı sütunda (dr=±1)
static void print_neighbor(const char *label, const tag_t *t, int dr, int dc)
{
    int best = -1, bd = 0;
    for (int j = 0; j < s_count; j++) {
        const tag_t *o = &s_tags[j];
        if (o == t || o->island != t->island) {
            continue;
        }
        int d;
        if (dc) {
            if (o->row != t->row) {
                continue;
            }
            d = (o->col - t->col) * dc;
        } else {
            if (o->col != t->col) {
                continue;
            }
            d = (o->row - t->row) * dr;
        }
        if (d > 0 && (best < 0 || d < bd)) {
            best = j;
            bd = d;
        }
    }
    if (best < 0) {
        printf("  %s: -  ", label);
    } else {
        printf("  %s: #%-3d", label, best + 1);
    }
}

static void print_island(uint16_t id, int rows, int cols)
{
    // Tagları (satır, sütun) sırasına diz
    int n = 0;
    for (int i = 0; i < s_count; i++) {
        if (s_tags[i].island == id) {
            s_idx[n++] = (int16_t)i;
        }
    }
    for (int i = 1; i < n; i++) {
        int16_t v = s_idx[i];
        int key = s_tags[v].row * 1024 + s_tags[v].col;
        int j = i - 1;
        for (; j >= 0 && s_tags[s_idx[j]].row * 1024 + s_tags[s_idx[j]].col > key; j--) {
            s_idx[j + 1] = s_idx[j];
        }
        s_idx[j + 1] = v;
    }

    // Dağınık yerleşimde ızgara çok büyüyüp seri portu uzun süre meşgul etmesin
    bool draw = rows * cols <= 1500;
    if (draw) {
        printf("       ");
        for (int c = 1; c <= cols; c++) {
            printf("%5d", c);
        }
        putchar('\n');
    } else {
        printf("  (izgara cok genis: %d satir x %d sutun; yalnizca liste yaziliyor)\n", rows, cols);
    }
    int p = 0;
    for (int r = 1; draw && r <= rows; r++) {
        printf("  %4d ", r);
        for (int c = 1; c <= cols; c++) {
            if (p < n && s_tags[s_idx[p]].row == r && s_tags[s_idx[p]].col == c) {
                char buf[8];
                snprintf(buf, sizeof(buf), "#%d", s_idx[p] + 1);
                printf("%5s", buf);
                p++;
            } else {
                printf("    .");
            }
        }
        putchar('\n');
    }
    for (int a = 0; a < n; a++) {
        const tag_t *t = &s_tags[s_idx[a]];
        printf("  #%-3d [", s_idx[a] + 1);
        print_uid(t);
        printf("] satir %d, sutun %d |", t->row, t->col);
        print_neighbor("sol", t, 0, -1);
        print_neighbor("sag", t, 0, 1);
        print_neighbor("ust", t, -1, 0);
        print_neighbor("alt", t, 1, 0);
        printf(" | %u okuma%s\n", (unsigned)t->obs, t->fixed ? " | sabit" : (s_locked ? " | aday" : ""));
    }
}

void tagmap_print(bool force)
{
    if (s_count == 0) {
        if (force) {
            printf("Harita bos: henuz tag okunmadi.\n");
        }
        return;
    }

    // Parçalar, büyükten küçüğe
    int ni = 0;
    for (int i = 0; i < s_count; i++) {
        int k = 0;
        while (k < ni && s_isl_id[k] != s_tags[i].island) {
            k++;
        }
        if (k == ni) {
            s_isl_id[ni] = s_tags[i].island;
            s_isl_n[ni] = 0;
            ni++;
        }
        s_isl_n[k]++;
    }
    for (int i = 1; i < ni; i++) {
        uint16_t id = s_isl_id[i];
        int16_t cnt = s_isl_n[i];
        int j = i - 1;
        for (; j >= 0 && s_isl_n[j] < cnt; j--) {
            s_isl_id[j + 1] = s_isl_id[j];
            s_isl_n[j + 1] = s_isl_n[j];
        }
        s_isl_id[j + 1] = id;
        s_isl_n[j + 1] = cnt;
    }

    // Yerleşimi hesapla; son yazdırılanla aynıysa tekrar yazma
    uint32_t sig = 2166136261u;
    for (int k = 0; k < ni; k++) {
        int rows, cols;
        layout_island(s_isl_id[k], &rows, &cols);
        s_isl_rows[k] = (int16_t)rows;
        s_isl_cols[k] = (int16_t)cols;
    }
    for (int i = 0; i < s_count; i++) {
        uint32_t v = ((uint32_t)s_tags[i].island << 20) ^ ((uint32_t)s_tags[i].row << 10) ^ (uint32_t)s_tags[i].col;
        sig = (sig ^ v) * 16777619u;
    }
    if (!force && sig == s_printed_sig) {
        return;
    }
    s_printed_sig = sig;

    printf("\n========== TAG HARITASI: %d tag ==========\n", s_count);
    if (s_locked) {
        int nf = 0;
        for (int i = 0; i < s_count; i++) {
            nf += s_tags[i].fixed;
        }
        printf("Referans kilitli: %d sabit tag (yerleri degismez), %d aday (olcum birikince kendiliginden sabitlenir).\n",
               nf, s_count - nf);
    }
    printf("Yon: haritanin ustu = tarayicinin ust kenari. Satir 1 en ust, sutun 1 en sol.\n");
    for (int k = 0; k < ni; k++) {
        if (k > 0) {
            printf("--- Ayri parca %d (ana haritaya gore yeri bilinmiyor; aradaki bolgeyi tarayin) ---\n", k + 1);
        }
        print_island(s_isl_id[k], s_isl_rows[k], s_isl_cols[k]);
    }
    printf("==========================================\n\n");
}

void tagmap_lock(void)
{
    if (s_count == 0) {
        printf("Referans alinamadi: henuz tag okunmadi.\n");
        return;
    }
    // İlk kilitte referans = en büyük parça; sonrakilerde aynı parça genişler
    uint16_t id = s_base_island;
    if (!s_locked) {
        int best = 0;
        for (int i = 0; i < s_count; i++) {
            int c = 0;
            for (int j = 0; j < s_count; j++) {
                c += s_tags[j].island == s_tags[i].island;
            }
            if (c > best) {
                best = c;
                id = s_tags[i].island;
            }
        }
    }
    int rows, cols;
    layout_island(id, &rows, &cols);       // s_gx/s_gy: parçadaki tagların hücreleri
    int a = 0, added = 0;
    for (int i = 0; i < s_count; i++) {
        if (s_tags[i].island != id) {
            continue;
        }
        added += !s_tags[i].fixed;
        s_tags[i].fixed = true;
        s_tags[i].cx = s_gx[a];
        s_tags[i].cy = s_gy[a];
        a++;
    }
    s_locked = true;
    s_base_island = id;
    s_base_cell_x = s_last_cell_x;
    s_base_cell_y = s_last_cell_y;
    s_base_ph_x = s_last_ph_x;
    s_base_ph_y = s_last_ph_y;
    printf("Referans harita kilitlendi: %d tag sabitlendi (toplam %d sabit).\n", added, a);
    tagmap_print(true);
}
