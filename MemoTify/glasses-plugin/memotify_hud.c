/*
 * MemoTify HUD — glasses-side renderer for the MemoTify phone plugin.
 *
 * The phone owns every piece of state (Spotify playback, lyric timing, look).
 * This plugin lays out, splits long lines, fades history and reports geometry.
 *
 * Protocol "sanjustin.memotify" v1.0 (GM 0x0F/0x28 down, 0x29 up, big-endian):
 *   0x4D00 PING      1 byte               -> replies HELLO
 *   0x4D01 TRACK     u32 duration_ms, u8 n, title[n], u8 m, artist[m]
 *   0x4D02 PROGRESS  u32 position_ms, u8 playing
 *   0x4D03 LINE      u32 hold_ms, u8 flags (1 no-anim, 2 placeholder), utf8
 *   0x4D04 CLOCK     u8 h, u8 m, u8 s, u8 phone_batt (255 unknown), u8 chg
 *   0x4D05 UI        u8 font_size, u8 history_lines, u8 flags, u8 align,
 *                    u8 brightness (0 restore, 1..10), u8 chunk_ds (0 default)
 *   0x4D06 COVER     u8 w, u8 h, u8 flags (1 clear), 16x u32 BGRA pal, 4bit idx
 *   0x4D80 HELLO up  u8 proto, u16 w, u16 h, u8 caps (1 brightness, 2 battery)
 */
#include "gm_plugin_lvgl_api.h"
#include "gm_plugin_libc.h"

#define PROTO_VERSION 1U

#define CH_PING     0x4D00U
#define CH_TRACK    0x4D01U
#define CH_PROGRESS 0x4D02U
#define CH_LINE     0x4D03U
#define CH_CLOCK    0x4D04U
#define CH_UI       0x4D05U
#define CH_COVER    0x4D06U
#define CH_HELLO    0x4D80U

#define LINE_NO_ANIM     0x01U
#define LINE_PLACEHOLDER 0x02U

#define UI_SHOW_BAR    0x01U
#define UI_SHOW_TIMES  0x02U
#define UI_SHOW_TRACK  0x04U
#define UI_INVERT      0x08U

/* Layout, logical px. One shared margin keeps every row's edges aligned. */
#define MARGIN      22
#define TOP         18
#define ROW_GAP     8
#define BAR_H       6
#define TIME_GAP    12
#define BOX_PAD_X   16
#define BOX_PAD_Y   10
#define BOX_BORDER  3
#define BOX_RADIUS  12

/* Album cover: phone sends ready-to-blit INDEXED_4BIT (16 BGRA entries then
 * packed 4-bit indexes, even x in the high nibble). We never decode JPEG. */
#define COVER_MAX      64
#define COVER_PAL      64U
#define COVER_GAP      14
#define COVER_PAYLOAD_MAX (COVER_PAL + ((COVER_MAX + 1U) / 2U) * COVER_MAX)

#define ANIM_MS      320U
#define MAX_TEXT     256U
#define MAX_CHUNKS   6U
#define DEF_CHUNK_MS 2500U

/* GRAY_4 levels 0..15 */
#define G_WHITE  15U
#define G_DIM    12U
#define G_TRACK   4U

#define OPA_CUR 255
#define OPA_H0  175
#define OPA_H1   95

typedef struct {
    const gm_plugin_host_api_t *host;
    const gm_plugin_lvgl_api_t *ui;
    const gm_plugin_libc_extension_api_t *libc;
    gm_plugin_lvgl_obj_t *root;

    /* geometry */
    int32_t W, H, lh_def, lh_large;
    int32_t lh_cur, lh_hist;
    const gm_plugin_lvgl_font_t *font_cur;
    const gm_plugin_lvgl_font_t *font_hist;
    int32_t box_x, box_y, box_w, box_h, cur_x, cur_y, inner_w;
    int32_t bar_x, bar_y, bar_w, status_y, content_top;
    int32_t slot_y[2];
    int slots;

    /* objects */
    gm_plugin_lvgl_obj_t *bg, *title, *artist, *elapsed, *total;
    gm_plugin_lvgl_obj_t *bar_track, *bar_fill, *status, *box, *cur;
    gm_plugin_lvgl_obj_t *hist[2];

    /* album cover */
    gm_plugin_lvgl_obj_t *cover;
    gm_plugin_lvgl_image_dsc_t cover_dsc;
    uint8_t cover_w, cover_h;
    bool cover_valid;

    /* text state */
    char track_title[128], track_artist[128];
    char cur_text[MAX_TEXT];
    char hist_text[2][MAX_TEXT];
    bool cur_is_placeholder;

    /* long-line splitting */
    char line_buf[MAX_TEXT];
    uint16_t chunk_off[MAX_CHUNKS], chunk_len[MAX_CHUNKS];
    uint8_t chunk_count, chunk_next;
    uint32_t chunk_dwell_ms, line_clock;

    /* fade-in of the current line */
    uint32_t anim_t;
    bool animating;

    /* playback */
    uint32_t duration_ms, pos_ms, pos_at;
    bool playing;
    int32_t last_fill_w, last_elapsed_s;

    /* clock */
    bool clock_valid;
    uint32_t clock_base_s, clock_at;
    uint8_t phone_batt, phone_chg;
    int32_t last_minute;

    /* appearance (from CH_UI) */
    uint8_t font_size, history_lines, ui_flags, text_align;
    bool invert;

    /* brightness ownership */
    bool can_brightness, brightness_owned;
    uint8_t initial_brightness;

    bool hello_pending, started;
    uint32_t hello_wait;
} hud_t;

static hud_t s;

/* LVGL borrows this payload until the next image_set_source(); it must stay
 * readable and unchanged, and its palette is read as 32-bit words. */
_Alignas(4) static uint8_t s_cover_data[COVER_PAYLOAD_MAX];

/* ------------------------------------------------------------- tiny helpers */

static gm_plugin_lvgl_style_value_t num(int32_t v) { return gm_plugin_lvgl_style_number(v); }
static gm_plugin_lvgl_style_value_t gray(uint8_t g) { return gm_plugin_lvgl_style_color((uint8_t)((g << 4) | g)); }
static gm_plugin_lvgl_style_value_t fontv(const gm_plugin_lvgl_font_t *f)
{
    gm_plugin_lvgl_style_value_t v = {0};
    v.ptr = f;
    return v;
}
static void st(gm_plugin_lvgl_obj_t *o, gm_plugin_lvgl_style_prop_t p, gm_plugin_lvgl_style_value_t v)
{
    if (o != 0) s.ui->style_set(o, p, v, GM_PLUGIN_LVGL_SELECTOR_MAIN);
}
static uint32_t rd32(const uint8_t *d)
{
    return ((uint32_t)d[0] << 24) | ((uint32_t)d[1] << 16) | ((uint32_t)d[2] << 8) | d[3];
}
static uint8_t fg_level(void) { return s.invert ? 0U : G_WHITE; }
static uint8_t dim_level(void) { return s.invert ? 4U : G_DIM; }
static uint8_t bg_level(void) { return s.invert ? G_WHITE : 0U; }

static void plain(gm_plugin_lvgl_obj_t *o)
{
    st(o, GM_PLUGIN_LVGL_STYLE_PAD_TOP, num(0));
    st(o, GM_PLUGIN_LVGL_STYLE_PAD_BOTTOM, num(0));
    st(o, GM_PLUGIN_LVGL_STYLE_PAD_LEFT, num(0));
    st(o, GM_PLUGIN_LVGL_STYLE_PAD_RIGHT, num(0));
    st(o, GM_PLUGIN_LVGL_STYLE_BORDER_WIDTH, num(0));
    st(o, GM_PLUGIN_LVGL_STYLE_OUTLINE_WIDTH, num(0));
    st(o, GM_PLUGIN_LVGL_STYLE_SHADOW_WIDTH, num(0));
    if (o != 0) s.ui->obj_clear_flag(o, GM_PLUGIN_LVGL_FLAG_SCROLLABLE);
}

static gm_plugin_lvgl_obj_t *rect(gm_plugin_lvgl_obj_t *parent, int32_t x, int32_t y,
                                  int32_t w, int32_t h, uint8_t fill, int32_t radius)
{
    gm_plugin_lvgl_obj_t *o = s.ui->obj_create(parent);
    if (o == 0) return 0;
    plain(o);
    s.ui->obj_set_pos(o, x, y);
    s.ui->obj_set_size(o, w, h);
    st(o, GM_PLUGIN_LVGL_STYLE_BG_COLOR, gray(fill));
    st(o, GM_PLUGIN_LVGL_STYLE_BG_OPA, num(GM_PLUGIN_LVGL_OPA_COVER));
    st(o, GM_PLUGIN_LVGL_STYLE_RADIUS, num(radius));
    return o;
}

static gm_plugin_lvgl_obj_t *mklabel(int32_t x, int32_t y, int32_t w, int32_t h,
                                     const gm_plugin_lvgl_font_t *font, uint8_t g,
                                     uint8_t align, gm_plugin_lvgl_label_mode_t mode)
{
    gm_plugin_lvgl_obj_t *o = s.ui->label_create(s.root);
    if (o == 0) return 0;
    plain(o);
    s.ui->label_set_long_mode(o, mode);
    s.ui->obj_set_pos(o, x, y);
    s.ui->obj_set_size(o, w, h);
    st(o, GM_PLUGIN_LVGL_STYLE_BG_OPA, num(GM_PLUGIN_LVGL_OPA_TRANSPARENT));
    st(o, GM_PLUGIN_LVGL_STYLE_TEXT_FONT, fontv(font));
    st(o, GM_PLUGIN_LVGL_STYLE_TEXT_COLOR, gray(g));
    st(o, GM_PLUGIN_LVGL_STYLE_TEXT_OPA, num(OPA_CUR));
    st(o, GM_PLUGIN_LVGL_STYLE_TEXT_ALIGN, num(align));
    s.ui->label_set_text(o, "");
    return o;
}

static void set_opa(gm_plugin_lvgl_obj_t *o, int32_t opa)
{
    if (opa < 0) opa = 0;
    if (opa > 255) opa = 255;
    st(o, GM_PLUGIN_LVGL_STYLE_TEXT_OPA, num(opa));
}

static void show(gm_plugin_lvgl_obj_t *o, bool visible)
{
    if (o == 0) return;
    if (visible) s.ui->obj_clear_flag(o, GM_PLUGIN_LVGL_FLAG_HIDDEN);
    else s.ui->obj_add_flag(o, GM_PLUGIN_LVGL_FLAG_HIDDEN);
}

static void fmt_time(char *out, uint32_t cap, uint32_t ms, bool valid)
{
    uint32_t t = ms / 1000U;
    if (!valid) { s.libc->snprintf(out, cap, "--:--"); return; }
    if (t >= 3600U)
        s.libc->snprintf(out, cap, "%u:%02u:%02u", (unsigned)(t / 3600U),
                         (unsigned)((t / 60U) % 60U), (unsigned)(t % 60U));
    else
        s.libc->snprintf(out, cap, "%u:%02u", (unsigned)(t / 60U), (unsigned)(t % 60U));
}

static int32_t text_w(const char *t, const gm_plugin_lvgl_font_t *f)
{
    gm_plugin_lvgl_point_t p;
    p.x = 0; p.y = 0;
    s.ui->text_get_size(&p, t, f, 0, 0, 10000, GM_PLUGIN_LVGL_TEXT_FLAG_NONE);
    return p.x;
}

static uint32_t now_pos_ms(void)
{
    uint32_t pos = s.pos_ms;
    if (s.playing) {
        uint32_t dt = s.host->monotonic_ms() - s.pos_at;
        pos += dt;
    }
    if (s.duration_ms != 0U && pos > s.duration_ms) pos = s.duration_ms;
    return pos;
}

/* ------------------------------------------------------------------ layout */

static void pick_fonts(void)
{
    /* The Host exposes exactly two fonts. S uses the default; M and L use the
     * large one, and L also drops the history to give the line full width. */
    s.font_cur = (s.font_size == 0U) ? s.ui->font_default : s.ui->font_large;
    s.lh_cur = s.ui->font_get_line_height(s.font_cur);
    s.font_hist = (s.font_size == 0U) ? s.ui->font_default : s.ui->font_large;
    s.lh_hist = s.ui->font_get_line_height(s.font_hist);
}

static void compute_layout(void)
{
    int32_t time_w, prog_y, region, slot_h;
    bool show_track = (s.ui_flags & UI_SHOW_TRACK) != 0U;
    bool show_bar = (s.ui_flags & UI_SHOW_BAR) != 0U;
    bool show_times = (s.ui_flags & UI_SHOW_TIMES) != 0U;

    s.lh_def = s.ui->font_get_line_height(s.ui->font_default);
    s.lh_large = s.ui->font_get_line_height(s.ui->font_large);
    pick_fonts();

    /* current line: bordered box pinned to the bottom */
    s.box_h = s.lh_cur + 2 * BOX_PAD_Y + 2 * BOX_BORDER;
    s.box_x = MARGIN;
    s.box_w = s.W - 2 * MARGIN;
    s.box_y = s.H - MARGIN - s.box_h;
    s.inner_w = s.box_w - 2 * (BOX_PAD_X + BOX_BORDER);
    s.cur_x = s.box_x + BOX_BORDER + BOX_PAD_X;
    s.cur_y = s.box_y + (s.box_h - s.lh_cur) / 2;

    s.status_y = s.box_y - 4 - s.lh_def;

    /* top block: optional title/artist, optional progress row */
    prog_y = TOP;
    if (show_track) prog_y += s.lh_large + 2 + s.lh_def + ROW_GAP + 2;
    time_w = text_w("00:00", s.ui->font_default) + 4;
    s.bar_x = MARGIN + (show_times ? time_w + TIME_GAP : 0);
    s.bar_w = s.W - MARGIN - s.bar_x - (show_times ? time_w + TIME_GAP : 0);
    s.bar_y = prog_y + (s.lh_def - BAR_H) / 2;
    s.content_top = (show_bar || show_times) ? prog_y + s.lh_def + ROW_GAP : prog_y;

    /* history slots between the top block and the status row */
    region = s.status_y - s.content_top;
    slot_h = s.lh_hist + 8;
    s.slots = (int)s.history_lines;
    if (s.slots > 2) s.slots = 2;
    while (s.slots > 0 && region < s.slots * slot_h) s.slots--;
    if (s.slots == 2) {
        int32_t extra = (region - 2 * slot_h) / 3;
        if (extra > 14) extra = 14;
        slot_h += extra;
    }
    s.slot_y[0] = s.status_y - 4 - s.lh_hist;
    s.slot_y[1] = s.slot_y[0] - slot_h;

    s.last_fill_w = -1;
    s.last_elapsed_s = -1;
    s.last_minute = -2;

    s.host->log("memotify layout: %dx%d cur_lh=%d slots=%d box_y=%d flags=%02x",
                (int)s.W, (int)s.H, (int)s.lh_cur, s.slots, (int)s.box_y, (unsigned)s.ui_flags);
}

/* ------------------------------------------------------------------ redraw */

static void apply_history_text(void);
static void apply_cover(void);
static void layout_text_column(void);
static void split_line(void);
static void show_chunk(uint8_t index, bool animate);

static void update_progress(bool force)
{
    char buf[16];
    uint32_t pos = now_pos_ms();
    int32_t fill_w = 0;
    int32_t elapsed_s;

    if (s.bar_fill != 0 && s.duration_ms != 0U) {
        /* 32-bit muldiv only: no 64-bit divide helpers exist on RV32. */
        uint32_t pct = (pos / 64U) * 1000U / ((s.duration_ms / 64U) + 1U);
        if (pct > 1000U) pct = 1000U;
        fill_w = (int32_t)((uint32_t)s.bar_w * pct / 1000U);
    }
    if (s.bar_fill != 0 && (force || fill_w != s.last_fill_w)) {
        s.ui->obj_set_size(s.bar_fill, fill_w, BAR_H);
        s.last_fill_w = fill_w;
    }
    elapsed_s = (int32_t)(pos / 1000U);
    if (s.elapsed != 0 && (force || elapsed_s != s.last_elapsed_s)) {
        fmt_time(buf, sizeof(buf), pos, true);
        s.ui->label_set_text(s.elapsed, buf);
        s.last_elapsed_s = elapsed_s;
    }
}

static void update_status(bool force)
{
    char buf[48];
    uint32_t secs;
    int32_t minute;
    if (s.status == 0) return;
    if (!s.clock_valid) {
        if (force) s.ui->label_set_text(s.status, "");
        return;
    }
    secs = s.clock_base_s + (s.host->monotonic_ms() - s.clock_at) / 1000U;
    minute = (int32_t)((secs / 60U) % 1440U);
    if (!force && minute == s.last_minute) return;
    s.last_minute = minute;
    if (s.phone_batt == 255U)
        s.libc->snprintf(buf, sizeof(buf), "%u:%02u",
                         (unsigned)((secs / 3600U) % 24U), (unsigned)((secs / 60U) % 60U));
    else
        s.libc->snprintf(buf, sizeof(buf), "%u:%02u   %u%%%s",
                         (unsigned)((secs / 3600U) % 24U), (unsigned)((secs / 60U) % 60U),
                         (unsigned)s.phone_batt, s.phone_chg ? "+" : "");
    s.ui->label_set_text(s.status, buf);
}

static void apply_theme(void)
{
    int i;
    st(s.bg, GM_PLUGIN_LVGL_STYLE_BG_COLOR, gray(bg_level()));
    st(s.title, GM_PLUGIN_LVGL_STYLE_TEXT_COLOR, gray(fg_level()));
    st(s.artist, GM_PLUGIN_LVGL_STYLE_TEXT_COLOR, gray(dim_level()));
    st(s.elapsed, GM_PLUGIN_LVGL_STYLE_TEXT_COLOR, gray(dim_level()));
    st(s.total, GM_PLUGIN_LVGL_STYLE_TEXT_COLOR, gray(dim_level()));
    st(s.status, GM_PLUGIN_LVGL_STYLE_TEXT_COLOR, gray(dim_level()));
    st(s.cur, GM_PLUGIN_LVGL_STYLE_TEXT_COLOR, gray(fg_level()));
    /* The box interior must follow the page, or the inverted theme leaves a
     * dark box with dark text on a light page: an invisible current line. */
    st(s.box, GM_PLUGIN_LVGL_STYLE_BG_COLOR, gray(bg_level()));
    st(s.box, GM_PLUGIN_LVGL_STYLE_BORDER_COLOR, gray(dim_level()));
    st(s.bar_track, GM_PLUGIN_LVGL_STYLE_BG_COLOR, gray(s.invert ? 11U : G_TRACK));
    st(s.bar_fill, GM_PLUGIN_LVGL_STYLE_BG_COLOR, gray(fg_level()));
    for (i = 0; i < 2; i++) st(s.hist[i], GM_PLUGIN_LVGL_STYLE_TEXT_COLOR, gray(fg_level()));
}

/*
 * Size the title/artist column. Called from apply_appearance() AND from
 * apply_cover(): the cover usually arrives on its own message long after the
 * last CH_UI, and without re-running this a long title would be laid out at
 * full width and draw straight under the art.
 */
static void layout_text_column(void)
{
    int32_t avail = s.W - 2 * MARGIN;
    if (s.title == 0 || s.artist == 0) return;
    /* Shrink the text column when a cover is showing, so a long title is
     * ellipsised instead of colliding with the art. */
    if (s.cover_valid && s.cover_w != 0U)
        avail -= (int32_t)s.cover_w + COVER_GAP;
    if (avail < 80) avail = 80;
    s.ui->obj_set_pos(s.title, MARGIN, TOP);
    s.ui->obj_set_size(s.title, avail, s.lh_large);
    s.ui->obj_set_pos(s.artist, MARGIN, TOP + s.lh_large + 2);
    s.ui->obj_set_size(s.artist, avail, s.lh_def);
}

/* Re-position and re-show every object for the current appearance settings. */
static void apply_appearance(void)
{
    bool show_track = (s.ui_flags & UI_SHOW_TRACK) != 0U;
    bool show_bar = (s.ui_flags & UI_SHOW_BAR) != 0U;
    bool show_times = (s.ui_flags & UI_SHOW_TIMES) != 0U;
    int32_t time_w = text_w("00:00", s.ui->font_default) + 4;
    int32_t prog_y = s.bar_y - (s.lh_def - BAR_H) / 2;
    int32_t content_w = s.W - 2 * MARGIN;
    int i;

    layout_text_column();
    show(s.title, show_track);
    show(s.artist, show_track);

    s.ui->obj_set_pos(s.elapsed, MARGIN, prog_y);
    s.ui->obj_set_size(s.elapsed, time_w, s.lh_def);
    s.ui->obj_set_pos(s.total, s.W - MARGIN - time_w, prog_y);
    s.ui->obj_set_size(s.total, time_w, s.lh_def);
    show(s.elapsed, show_times);
    show(s.total, show_times);

    s.ui->obj_set_pos(s.bar_track, s.bar_x, s.bar_y);
    s.ui->obj_set_size(s.bar_track, s.bar_w, BAR_H);
    show(s.bar_track, show_bar);

    s.ui->obj_set_pos(s.status, s.box_x, s.status_y);
    s.ui->obj_set_size(s.status, s.box_w, s.lh_def);

    s.ui->obj_set_pos(s.box, s.box_x, s.box_y);
    s.ui->obj_set_size(s.box, s.box_w, s.box_h);
    s.ui->obj_set_pos(s.cur, s.cur_x, s.cur_y);
    s.ui->obj_set_size(s.cur, s.inner_w, s.lh_cur);
    st(s.cur, GM_PLUGIN_LVGL_STYLE_TEXT_FONT, fontv(s.font_cur));
    st(s.cur, GM_PLUGIN_LVGL_STYLE_TEXT_ALIGN, num(s.text_align + 1));  /* 0,1,2 -> LEFT,CENTER,RIGHT */

    for (i = 0; i < 2; i++) {
        s.ui->obj_set_pos(s.hist[i], MARGIN, s.slot_y[i]);
        s.ui->obj_set_size(s.hist[i], content_w, s.lh_hist);
        st(s.hist[i], GM_PLUGIN_LVGL_STYLE_TEXT_FONT, fontv(s.font_hist));
        st(s.hist[i], GM_PLUGIN_LVGL_STYLE_TEXT_ALIGN, num(s.text_align + 1));
        set_opa(s.hist[i], i == 0 ? OPA_H0 : OPA_H1);
        show(s.hist[i], i < s.slots);
    }

    apply_theme();
    apply_history_text();
    update_progress(true);
    update_status(true);
    apply_cover();
}

static gm_plugin_result_t build_ui(void)
{
    s.bg = rect(s.root, 0, 0, s.W, s.H, bg_level(), 0);
    if (s.bg == 0) return GM_PLUGIN_ENOMEM;

    s.title = mklabel(MARGIN, TOP, s.W - 2 * MARGIN, s.lh_large, s.ui->font_large,
                      fg_level(), GM_PLUGIN_LVGL_TEXT_ALIGN_LEFT, GM_PLUGIN_LVGL_LABEL_DOT);
    s.artist = mklabel(MARGIN, TOP + s.lh_large + 2, s.W - 2 * MARGIN, s.lh_def, s.ui->font_default,
                       dim_level(), GM_PLUGIN_LVGL_TEXT_ALIGN_LEFT, GM_PLUGIN_LVGL_LABEL_DOT);
    s.elapsed = mklabel(MARGIN, s.bar_y, 60, s.lh_def, s.ui->font_default, dim_level(),
                        GM_PLUGIN_LVGL_TEXT_ALIGN_LEFT, GM_PLUGIN_LVGL_LABEL_CLIP);
    s.total = mklabel(s.W - MARGIN - 60, s.bar_y, 60, s.lh_def, s.ui->font_default, dim_level(),
                      GM_PLUGIN_LVGL_TEXT_ALIGN_RIGHT, GM_PLUGIN_LVGL_LABEL_CLIP);
    s.bar_track = rect(s.root, s.bar_x, s.bar_y, s.bar_w, BAR_H, G_TRACK, BAR_H / 2);
    s.bar_fill = (s.bar_track != 0) ? rect(s.bar_track, 0, 0, 0, BAR_H, fg_level(), BAR_H / 2) : 0;
    s.status = mklabel(s.box_x, s.status_y, s.box_w, s.lh_def, s.ui->font_default, dim_level(),
                       GM_PLUGIN_LVGL_TEXT_ALIGN_RIGHT, GM_PLUGIN_LVGL_LABEL_CLIP);

    s.box = rect(s.root, s.box_x, s.box_y, s.box_w, s.box_h, bg_level(), BOX_RADIUS);
    if (s.box != 0) {
        st(s.box, GM_PLUGIN_LVGL_STYLE_BORDER_WIDTH, num(BOX_BORDER));
        st(s.box, GM_PLUGIN_LVGL_STYLE_BORDER_COLOR, gray(dim_level()));
    }
    /* The current line is a ROOT-level label drawn over the box at absolute
     * coordinates: Host LVGL child padding is unreliable on this target. */
    s.cur = mklabel(s.cur_x, s.cur_y, s.inner_w, s.lh_cur, s.font_cur, fg_level(),
                    GM_PLUGIN_LVGL_TEXT_ALIGN_LEFT, GM_PLUGIN_LVGL_LABEL_CLIP);
    s.hist[0] = mklabel(MARGIN, s.slot_y[0], s.W - 2 * MARGIN, s.lh_hist, s.font_hist,
                        fg_level(), GM_PLUGIN_LVGL_TEXT_ALIGN_LEFT, GM_PLUGIN_LVGL_LABEL_CLIP);
    s.hist[1] = mklabel(MARGIN, s.slot_y[1], s.W - 2 * MARGIN, s.lh_hist, s.font_hist,
                        fg_level(), GM_PLUGIN_LVGL_TEXT_ALIGN_LEFT, GM_PLUGIN_LVGL_LABEL_CLIP);

    /* A valid 1x1 source is required up front; real art replaces it on
     * CH_COVER. Palette entry 0 stays black, so the placeholder is invisible. */
    s.libc->memset(s_cover_data, 0, COVER_PAL + 1U);
    s.cover_dsc.struct_size = (uint16_t)sizeof(gm_plugin_lvgl_image_dsc_t);
    s.cover_dsc.width = 1;
    s.cover_dsc.height = 1;
    s.cover_dsc.format = GM_PLUGIN_LVGL_IMAGE_INDEXED_4BIT;
    s.cover_dsc.reserved = 0U;
    s.cover_dsc.data = s_cover_data;
    s.cover_dsc.data_size = COVER_PAL + 1U;
    s.cover = s.ui->image_create(s.root, &s.cover_dsc);
    if (s.cover != 0) {
        plain(s.cover);
        show(s.cover, false);
    }

    if (s.cover == 0 || s.title == 0 || s.artist == 0 || s.elapsed == 0 || s.total == 0 || s.bar_track == 0 ||
        s.bar_fill == 0 || s.status == 0 || s.box == 0 || s.cur == 0 ||
        s.hist[0] == 0 || s.hist[1] == 0)
        return GM_PLUGIN_ENOMEM;

    s.ui->label_set_text(s.cur, "Waiting for phone...");
    s.libc->strncpy(s.cur_text, "Waiting for phone...", sizeof(s.cur_text) - 1U);
    s.cur_is_placeholder = true;
    return GM_PLUGIN_OK;
}

/* --------------------------------------------------------------- lyric flow */

static void apply_history_text(void)
{
    int i;
    for (i = 0; i < 2; i++) {
        s.ui->label_set_text(s.hist[i], i < s.slots ? s.hist_text[i] : "");
    }
}

static void push_history(const char *text)
{
    if (s.slots <= 0 || text == 0 || text[0] == '\0') return;
    s.libc->memcpy(s.hist_text[1], s.hist_text[0], sizeof(s.hist_text[0]));
    s.libc->strncpy(s.hist_text[0], text, sizeof(s.hist_text[0]) - 1U);
    s.hist_text[0][sizeof(s.hist_text[0]) - 1U] = '\0';
    apply_history_text();
}

static void clear_history(void)
{
    s.libc->memset(s.hist_text, 0, sizeof(s.hist_text));
    apply_history_text();
}

/* Split line_buf into chunks that each fit inner_w, using Host text metrics. */
static void split_line(void)
{
    uint32_t offset = 0;
    uint32_t total = (uint32_t)s.libc->strlen(s.line_buf);
    s.chunk_count = 0;
    s.chunk_next = 0;
    while (offset < total && s.chunk_count < MAX_CHUNKS) {
        uint32_t used = s.ui->text_get_next_line(s.line_buf + offset, s.font_cur, 0,
                                                 s.inner_w, 0, GM_PLUGIN_LVGL_TEXT_FLAG_NONE);
        if (used == 0U) used = total - offset;        /* never loop forever */
        s.chunk_off[s.chunk_count] = (uint16_t)offset;
        s.chunk_len[s.chunk_count] = (uint16_t)used;
        s.chunk_count++;
        offset += used;
    }
    if (s.chunk_count == 0U) {
        s.chunk_off[0] = 0;
        s.chunk_len[0] = 0;
        s.chunk_count = 1U;
    }
}

static void show_chunk(uint8_t index, bool animate)
{
    char buf[MAX_TEXT];
    uint32_t len;
    if (index >= s.chunk_count) return;
    len = s.chunk_len[index];
    if (len > sizeof(buf) - 1U) len = sizeof(buf) - 1U;
    s.libc->memcpy(buf, s.line_buf + s.chunk_off[index], len);
    buf[len] = '\0';
    /* trim a leading space left by the wrap point */
    if (buf[0] == ' ') s.libc->memmove(buf, buf + 1, len);

    if (!s.cur_is_placeholder && s.cur_text[0] != '\0') push_history(s.cur_text);
    s.libc->strncpy(s.cur_text, buf, sizeof(s.cur_text) - 1U);
    s.cur_text[sizeof(s.cur_text) - 1U] = '\0';
    s.ui->label_set_text(s.cur, s.cur_text);
    if (animate) { s.anim_t = 0; s.animating = true; set_opa(s.cur, 0); }
    else { s.animating = false; set_opa(s.cur, OPA_CUR); }
}

static void set_line(const uint8_t *d, uint32_t n)
{
    uint32_t hold_ms, len;
    uint8_t flags;
    if (n < 5U) return;
    hold_ms = rd32(d);
    flags = d[4];
    len = n - 5U;
    if (len > sizeof(s.line_buf) - 1U) len = sizeof(s.line_buf) - 1U;
    s.libc->memcpy(s.line_buf, d + 5, len);
    s.line_buf[len] = '\0';

    split_line();
    /* Dwell: share the phone's hold time across chunks, bounded by the
     * phone-configured chunk dwell. 32-bit arithmetic only. */
    if (s.chunk_count > 1U && hold_ms != 0U) {
        uint32_t per = hold_ms / s.chunk_count;
        if (per < 400U) per = 400U;
        if (per > s.chunk_dwell_ms) per = s.chunk_dwell_ms;
        s.chunk_dwell_ms = per;
    }
    s.line_clock = 0;
    show_chunk(0, (flags & LINE_NO_ANIM) == 0U);
    s.chunk_next = 1U;
    s.cur_is_placeholder = (flags & LINE_PLACEHOLDER) != 0U;
    set_opa(s.cur, s.cur_is_placeholder ? OPA_H0 : (s.animating ? 0 : OPA_CUR));
}

static void set_track(const uint8_t *d, uint32_t n)
{
    char buf[16];
    uint32_t tl, al;
    if (n < 6U) return;
    s.duration_ms = rd32(d);
    tl = d[4];
    if (5U + tl + 1U > n) return;
    al = d[5U + tl];
    if (6U + tl + al > n) al = n - 6U - tl;
    if (tl > sizeof(s.track_title) - 1U) tl = sizeof(s.track_title) - 1U;
    if (al > sizeof(s.track_artist) - 1U) al = sizeof(s.track_artist) - 1U;
    s.libc->memcpy(s.track_title, d + 5, tl);
    s.track_title[tl] = '\0';
    s.libc->memcpy(s.track_artist, d + 6 + d[4], al);
    s.track_artist[al] = '\0';
    s.ui->label_set_text(s.title, s.track_title);
    s.ui->label_set_text(s.artist, s.track_artist);
    fmt_time(buf, sizeof(buf), s.duration_ms, s.duration_ms != 0U);
    s.ui->label_set_text(s.total, buf);

    s.pos_ms = 0;
    s.pos_at = s.host->monotonic_ms();
    clear_history();
    s.cur_text[0] = '\0';
    s.cur_is_placeholder = false;
    s.ui->label_set_text(s.cur, "");
    s.chunk_count = 0;
    s.chunk_next = 0;
    update_progress(true);
}

static void set_brightness(uint8_t level)
{
    if (!s.can_brightness) return;
    if (level == 0U) {
        if (s.brightness_owned) {
            (void)s.host->display_control.brightness_set((gm_plugin_display_brightness_t)s.initial_brightness);
            (void)s.host->display_control.auto_brightness_block(false);
            s.brightness_owned = false;
        }
        return;
    }
    if (level > 10U) level = 10U;
    if (!s.brightness_owned) {
        s.initial_brightness = (uint8_t)s.host->display_control.brightness_get();
        if (s.initial_brightness < 1U || s.initial_brightness > 10U) s.initial_brightness = 5U;
        (void)s.host->display_control.auto_brightness_block(true);
        s.brightness_owned = true;
    }
    (void)s.host->display_control.brightness_set((gm_plugin_display_brightness_t)level);
}

static void set_ui(const uint8_t *d, uint32_t n)
{
    if (n < 6U) return;
    s.font_size = d[0] > 2U ? 2U : d[0];
    s.history_lines = d[1] > 2U ? 2U : d[1];
    s.ui_flags = d[2];
    s.text_align = d[3] > 2U ? 0U : d[3];
    s.invert = (d[2] & UI_INVERT) != 0U;
    s.chunk_dwell_ms = d[5] == 0U ? DEF_CHUNK_MS : (uint32_t)d[5] * 100U;
    if (s.chunk_dwell_ms < 700U) s.chunk_dwell_ms = 700U;
    if (s.chunk_dwell_ms > 6000U) s.chunk_dwell_ms = 6000U;
    compute_layout();
    apply_appearance();
    s.ui->label_set_text(s.cur, s.cur_text);
    set_brightness(d[4]);
}

static void apply_cover(void)
{
    if (s.cover == 0) return;
    if (!s.cover_valid || s.cover_w == 0U || s.cover_h == 0U ||
        (s.ui_flags & UI_SHOW_TRACK) == 0U) {
        show(s.cover, false);
        layout_text_column();      /* give the width back when art goes away */
        return;
    }
    s.cover_dsc.struct_size = (uint16_t)sizeof(gm_plugin_lvgl_image_dsc_t);
    s.cover_dsc.width = s.cover_w;
    s.cover_dsc.height = s.cover_h;
    s.cover_dsc.format = GM_PLUGIN_LVGL_IMAGE_INDEXED_4BIT;
    s.cover_dsc.reserved = 0U;
    s.cover_dsc.data = s_cover_data;
    s.cover_dsc.data_size = COVER_PAL + ((uint32_t)(s.cover_w + 1U) / 2U) * s.cover_h;
    if (s.ui->image_set_source(s.cover, &s.cover_dsc) != GM_PLUGIN_OK) {
        show(s.cover, false);
        return;
    }
    /* Right-aligned with the content margin, level with the title row. Root-
     * level absolute coords: Host LVGL child padding is unreliable here. */
    s.ui->obj_set_pos(s.cover, s.W - MARGIN - s.cover_w, TOP);
    s.ui->obj_set_size(s.cover, s.cover_w, s.cover_h);
    show(s.cover, true);
    layout_text_column();          /* reserve the room the art now occupies */
}

/* CH_COVER: u8 w, u8 h, u8 flags, [16x u32 BGRA palette, packed indexes] */
static void set_cover(const uint8_t *d, uint32_t n)
{
    uint32_t need;
    if (n < 3U) return;
    if ((d[2] & 0x01U) != 0U || d[0] == 0U || d[1] == 0U) {   /* CLEAR */
        s.cover_valid = false;
        s.cover_w = 0U; s.cover_h = 0U;
        apply_cover();
        return;
    }
    if (d[0] > COVER_MAX || d[1] > COVER_MAX) return;
    need = COVER_PAL + ((uint32_t)(d[0] + 1U) / 2U) * d[1];
    if (n < 3U + need || need > sizeof(s_cover_data)) return;
    /* Copy: the event payload is borrowed for this callback only. */
    s.libc->memcpy(s_cover_data, d + 3, need);
    s.cover_w = d[0];
    s.cover_h = d[1];
    s.cover_valid = true;
    apply_cover();
}

static void send_hello(void)
{
    uint8_t p[6];
    p[0] = PROTO_VERSION;
    p[1] = (uint8_t)(s.W >> 8); p[2] = (uint8_t)s.W;
    p[3] = (uint8_t)(s.H >> 8); p[4] = (uint8_t)s.H;
    p[5] = (uint8_t)((s.can_brightness ? 1U : 0U) |
                     ((s.host->battery_percent != 0) ? 2U : 0U));
    if (s.host->bt_send(CH_HELLO, p, sizeof(p)) == GM_PLUGIN_OK) s.hello_pending = false;
}

/* --------------------------------------------------------------- lifecycle */

static gm_plugin_result_t on_start(void *ctx)
{
    gm_plugin_display_info_t info;
    gm_plugin_result_t r;
    (void)ctx;
    if (s.host->display_get_info(&info) != GM_PLUGIN_OK || info.width < 200U || info.height < 150U)
        return GM_PLUGIN_ENOTSUP;
    s.root = s.ui->root_get();
    if (s.root == 0) return GM_PLUGIN_ESTATE;
    s.ui->obj_clean(s.root);

    s.W = (int32_t)info.width;
    s.H = (int32_t)info.height;
    s.font_size = 1U;
    s.history_lines = 2U;
    s.ui_flags = UI_SHOW_BAR | UI_SHOW_TIMES | UI_SHOW_TRACK;
    s.text_align = 0U;
    s.invert = false;
    s.chunk_dwell_ms = DEF_CHUNK_MS;
    s.duration_ms = 0; s.pos_ms = 0; s.playing = false;
    s.clock_valid = false; s.phone_batt = 255U; s.phone_chg = 0;
    s.brightness_owned = false;
    s.animating = false;
    s.chunk_count = 0; s.chunk_next = 0;
    s.cover_valid = false;
    s.cover_w = 0U; s.cover_h = 0U;
    s.libc->memset(s.hist_text, 0, sizeof(s.hist_text));

    compute_layout();
    r = build_ui();
    if (r != GM_PLUGIN_OK) { s.ui->obj_clean(s.root); s.root = 0; return r; }
    apply_appearance();
    s.ui->label_set_text(s.cur, s.cur_text);

    s.hello_pending = true;
    s.hello_wait = 1000U;
    s.started = true;
    return GM_PLUGIN_OK;
}

static void on_loop(void *ctx, uint32_t elapsed)
{
    (void)ctx;
    if (!s.started) return;
    if (elapsed > 1000U) elapsed = 1000U;

    if (s.hello_pending) {
        s.hello_wait += elapsed;
        if (s.hello_wait >= 1000U) { s.hello_wait = 0; send_hello(); }
    }
    if (s.animating) {
        s.anim_t += elapsed;
        if (s.anim_t >= ANIM_MS) { s.animating = false; set_opa(s.cur, OPA_CUR); }
        else set_opa(s.cur, (int32_t)((uint32_t)OPA_CUR * s.anim_t / ANIM_MS));
    }
    if (s.chunk_next < s.chunk_count) {
        s.line_clock += elapsed;
        if (s.line_clock >= s.chunk_dwell_ms) {
            s.line_clock = 0;
            show_chunk(s.chunk_next, true);
            s.chunk_next++;
        }
    }
    update_progress(false);
    update_status(false);
}

static bool on_event(void *ctx, const gm_plugin_event_t *e)
{
    const uint8_t *d;
    uint32_t n;
    (void)ctx;
    if (e == 0 || !s.started) return false;
    if (e->type == GM_PLUGIN_EVENT_CONNECTION) {
        if (e->data.connection.connected) { s.hello_pending = true; s.hello_wait = 1000U; }
        return true;
    }
    if (e->type != GM_PLUGIN_EVENT_BT_MESSAGE) return false;
    d = e->data.bt.data;
    n = e->data.bt.length;
    if (n != 0U && d == 0) return false;
    switch (e->data.bt.channel) {
    case CH_PING:
        send_hello();
        return true;
    case CH_TRACK:
        set_track(d, n);
        return true;
    case CH_PROGRESS:
        if (n < 5U) return true;
        s.pos_ms = rd32(d);
        s.playing = d[4] != 0U;
        s.pos_at = s.host->monotonic_ms();
        update_progress(true);
        return true;
    case CH_LINE:
        set_line(d, n);
        return true;
    case CH_CLOCK:
        if (n < 5U) return true;
        s.clock_base_s = (uint32_t)d[0] * 3600U + (uint32_t)d[1] * 60U + d[2];
        s.clock_at = s.host->monotonic_ms();
        s.clock_valid = d[0] < 24U && d[1] < 60U;
        s.phone_batt = d[3];
        s.phone_chg = d[4];
        update_status(true);
        return true;
    case CH_UI:
        set_ui(d, n);
        return true;
    case CH_COVER:
        set_cover(d, n);
        return true;
    default:
        return false;
    }
}

static void on_stop(void *ctx)
{
    (void)ctx;
    set_brightness(0);
    s.started = false;
    if (s.root != 0) s.ui->obj_clean(s.root);
    s.root = 0;
    s.bg = s.title = s.artist = s.elapsed = s.total = 0;
    s.bar_track = s.bar_fill = s.status = s.box = s.cur = 0;
    s.hist[0] = s.hist[1] = 0;
    s.cover = 0;
    s.animating = false;
}

gm_plugin_result_t gm_plugin_entry(const gm_plugin_host_api_t *host, gm_plugin_descriptor_t *plugin)
{
    const gm_plugin_capabilities_t required = GM_PLUGIN_CAP_BLUETOOTH;
    if (host == 0 || plugin == 0 || host->log == 0 || host->monotonic_ms == 0 ||
        host->display_get_info == 0 || host->bt_send == 0 || host->graphics.lvgl == 0 ||
        !GM_PLUGIN_VERSION_COMPATIBLE(host->abi_version, GM_PLUGIN_ABI_MIN_VERSION) ||
        host->struct_size < GM_PLUGIN_HOST_API_MIN_SIZE ||
        plugin->struct_size < GM_PLUGIN_DESCRIPTOR_MIN_SIZE ||
        (host->capabilities & required) != required)
        return GM_PLUGIN_ENOTSUP;
    s.host = host;
    s.ui = host->graphics.lvgl;
    if (s.ui->struct_size < GM_PLUGIN_LVGL_API_MIN_SIZE ||
        !GM_PLUGIN_VERSION_COMPATIBLE(s.ui->api_version, GM_PLUGIN_LVGL_API_MIN_VERSION) ||
        s.ui->image_create == 0 || s.ui->image_set_source == 0 ||
        s.ui->text_get_next_line == 0 || s.ui->text_get_size == 0 || s.ui->font_get_line_height == 0)
        return GM_PLUGIN_EVERSION;
    if (gm_plugin_libc_get(host, &s.libc) != GM_PLUGIN_OK) return GM_PLUGIN_ENOTSUP;
    s.can_brightness = (host->capabilities & GM_PLUGIN_CAP_DISPLAY_CONTROL) != 0U &&
                       host->display_control.brightness_get != 0 &&
                       host->display_control.brightness_set != 0 &&
                       host->display_control.auto_brightness_block != 0;
    plugin->abi_version = GM_PLUGIN_ABI_MIN_VERSION;
    plugin->context = &s;
    plugin->on_start = on_start;
    plugin->on_loop = on_loop;
    plugin->on_event = on_event;
    plugin->on_stop = on_stop;
    return GM_PLUGIN_OK;
}
