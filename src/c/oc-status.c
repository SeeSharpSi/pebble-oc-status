// OC Status: a small Pebble dashboard for the OpenCode Pebble plugin.
//
// The watch never talks to OpenCode. PKJS owns the plugin subscriptions and sends this app a
// flat, ordered session list plus, on demand, one session's latest reply or current question.
// A braille-style dot cell spins beside work that is running; a solid dot marks anything that
// needs the user (a question, a permission request, or a finished reply they have not opened).

// The animation, visibility, marquee-cache, and capability policy below is plain C so the host
// test harness can compile and exercise the real code with OC_STATUS_ANIMATION_TEST defined.
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdint.h>

#define MAX_SESSIONS 20
#define SESSION_ID_LEN 64
#define SESSION_NAME_LEN 56
#define MAX_CHOICES 24
#define CHOICE_LABEL_LEN 56
#define QUESTION_ROW_HEIGHT 40
#define CHOICE_ROW_HEIGHT 40
#define SPINNER_INTERVAL_MS 80
#define MARQUEE_INTERVAL_MS 80
#define MARQUEE_STEP_PX 2
#define MARQUEE_GAP_PX 24
#define LIST_ROW_HEIGHT 38
#define HEADER_HEIGHT LIST_ROW_HEIGHT
#define HEADER_TOP PBL_IF_ROUND_ELSE(7, 0)
#define QUESTION_PROMPT_HEIGHT 30
#define SPINNER_BOX_HEIGHT 24
#define SPINNER_NUDGE 3
#define GROUP_COUNT_WIDTH 24
#define GROUP_COUNT_GAP 4
#define FOOTER_HEIGHT 18
#define DETAIL_BODY_Y HEADER_HEIGHT
#ifdef PBL_PLATFORM_APLITE
#define REPLIES_BUFFER_SIZE 1856
#define QUESTION_DESCRIPTION_LEN 384
#define CHOICE_DESCRIPTION_LEN 160
#define APP_MESSAGE_INBOX_SIZE 512
#define APP_MESSAGE_OUTBOX_SIZE 512
#else
#define REPLIES_BUFFER_SIZE 4400
#define QUESTION_DESCRIPTION_LEN 768
#define CHOICE_DESCRIPTION_LEN 240
#define APP_MESSAGE_INBOX_SIZE 1024
#define APP_MESSAGE_OUTBOX_SIZE 1024
#endif
#define REPLY_CAPACITY_BYTES (REPLIES_BUFFER_SIZE - 1)

#define OPEN_REPLY_TOKEN_MAX 0x7fffffffU
#define OPEN_REPLY_RETRY_MS 4000
#define OPEN_REPLY_MAX_ATTEMPTS 3

typedef enum {
  OC_OPEN_REPLY_HELLO_SKIP,
  OC_OPEN_REPLY_HELLO_NORMAL,
  OC_OPEN_REPLY_HELLO_TOKEN_ONLY
} OcOpenReplyHelloAction;

static OcOpenReplyHelloAction oc_open_reply_hello_action(bool have_list, bool pending) {
  if (have_list) return pending ? OC_OPEN_REPLY_HELLO_TOKEN_ONLY : OC_OPEN_REPLY_HELLO_SKIP;
  return OC_OPEN_REPLY_HELLO_NORMAL;
}

static bool oc_open_reply_retries_exhausted(int attempts) {
  return attempts >= OPEN_REPLY_MAX_ATTEMPTS;
}

#define FLAG_RUNNING 0x01
#define FLAG_ATTENTION 0x02
#define FLAG_QUESTION 0x04
#define FLAG_UNVIEWED 0x08
#define FLAG_SUBAGENT 0x10
#define FLAG_PERMISSION 0x20
#define FLAG_SUBAGENTS_RUNNING 0x40

static bool reason_dot_has_outline(uint8_t flags) {
  return !!(flags & (FLAG_PERMISSION | FLAG_QUESTION | FLAG_UNVIEWED));
}

#define DETAIL_REPLY 1
#define DETAIL_QUESTION 2
#define DETAIL_MESSAGE 3
#define DETAIL_PERMISSION 4
#define DETAIL_SEND 5
#define DETAIL_PERMISSION_DECISION 6
#define DETAIL_QUESTION_TEXT 7
#define DETAIL_ANSWER_TEXT 8
#define PROMPT_CHUNK_BYTES 100
#define MAX_CANNED_REPLIES 8
#define CANNED_TEXT_LEN 96
#ifdef PBL_PLATFORM_APLITE
#define PROMPT_TEXT_MAX 320
#else
#define PROMPT_TEXT_MAX 1024
#endif

static bool session_shows_spinner(uint8_t flags) {
  return (flags & (FLAG_RUNNING | FLAG_SUBAGENTS_RUNNING)) &&
         !(flags & (FLAG_PERMISSION | FLAG_QUESTION));
}

static uint8_t oc_clamp_subagent_count(int count) {
  if (count < 0) return 0;
  if (count > 255) return 255;
  return (uint8_t)count;
}

static uint8_t oc_subagent_count_value(int count) {
  return oc_clamp_subagent_count(count);
}

static int oc_group_count_slot_width(uint8_t count) {
  return count ? GROUP_COUNT_WIDTH + GROUP_COUNT_GAP : 0;
}

static int oc_group_count_x(uint8_t count, int icon_x) {
  return count ? icon_x - GROUP_COUNT_GAP - GROUP_COUNT_WIDTH : icon_x;
}

static void oc_format_group_count(uint8_t count, char text[4]) {
  if (count) snprintf(text, 4, "%u", (unsigned)count);
  else text[0] = '\0';
}

typedef enum {
  OC_SURFACE_NONE = 0,
  OC_SURFACE_LIST,
  OC_SURFACE_DETAIL,
} OcSurface;

typedef struct {
  bool app_focused;
  OcSurface surface;
  bool list_visible_spinner;
  bool detail_spinner;
} OcSpinnerState;

static bool oc_spinner_should_run(const OcSpinnerState *state) {
  if (!state || !state->app_focused) return false;
  if (state->surface == OC_SURFACE_LIST) return state->list_visible_spinner;
  if (state->surface == OC_SURFACE_DETAIL) return state->detail_spinner;
  return false;
}

typedef enum {
  OC_TIMER_KEEP = 0,
  OC_TIMER_START,
  OC_TIMER_CANCEL,
} OcTimerAction;

static OcTimerAction oc_spinner_timer_action(const OcSpinnerState *state, bool timer_active) {
  bool should_run = oc_spinner_should_run(state);
  if (should_run) return timer_active ? OC_TIMER_KEEP : OC_TIMER_START;
  return timer_active ? OC_TIMER_CANCEL : OC_TIMER_KEEP;
}

typedef struct {
  int first;
  int last;
} OcRowRange;

// Rows are laid out from content coordinate zero; scroll_y is signed content translation.
// A partially visible row counts, because its spinner pixels are already on screen.
static bool oc_visible_row_range(int row_count, int row_height, int viewport_height,
                                 int scroll_y, OcRowRange *range) {
  if (!range) return false;
  range->first = 0;
  range->last = -1;
  if (row_count <= 0 || row_height <= 0 || viewport_height <= 0) return false;
  int top = -scroll_y;
  int bottom = viewport_height - 1 - scroll_y;
  if (bottom < 0 || top >= row_count * row_height) return false;
  if (top < 0) top = 0;
  int first = top / row_height;
  int last = bottom / row_height;
  if (last >= row_count) last = row_count - 1;
  if (last < first) return false;
  range->first = first;
  range->last = last;
  return true;
}

#ifdef OC_STATUS_ANIMATION_TEST
static bool oc_visible_flags_have_spinner(const uint8_t *flags, int count,
                                          int row_height, int viewport_height,
                                          int scroll_y) {
  OcRowRange range;
  if (!flags || !oc_visible_row_range(count, row_height, viewport_height, scroll_y, &range)) {
    return false;
  }
  for (int i = range.first; i <= range.last; i++) {
    if (session_shows_spinner(flags[i])) return true;
  }
  return false;
}
#endif

#if !defined(PBL_PLATFORM_APLITE) || defined(OC_STATUS_ANIMATION_TEST)
typedef struct {
  bool app_focused;
  bool detail_visible;
  bool detail_on_top;
  bool question_mode;
  bool question_selected;
} OcMarqueeVisibility;

static bool oc_marquee_should_run(const OcMarqueeVisibility *state) {
  return state && state->app_focused && state->detail_visible && state->detail_on_top &&
         state->question_mode && state->question_selected;
}

typedef struct {
  bool valid;
  uint32_t text_version;
  int bounds_width;
  int text_width;
  int visible_width;
} OcMarqueeMetrics;

static void oc_marquee_metrics_clear(OcMarqueeMetrics *metrics) {
  if (!metrics) return;
  metrics->valid = false;
  metrics->text_version = 0;
  metrics->bounds_width = 0;
  metrics->text_width = 0;
  metrics->visible_width = 0;
}

static bool oc_marquee_metrics_match(const OcMarqueeMetrics *metrics, uint32_t text_version,
                                     int bounds_width) {
  return metrics && metrics->valid && metrics->text_version == text_version &&
         metrics->bounds_width == bounds_width;
}

static const OcMarqueeMetrics *oc_marquee_metrics_cached(const OcMarqueeMetrics *metrics,
                                                          uint32_t text_version,
                                                          int bounds_width) {
  return oc_marquee_metrics_match(metrics, text_version, bounds_width) ? metrics : NULL;
}

static void oc_marquee_metrics_store(OcMarqueeMetrics *metrics, uint32_t text_version,
                                     int bounds_width, int text_width, int visible_width) {
  if (!metrics) return;
  metrics->valid = true;
  metrics->text_version = text_version;
  metrics->bounds_width = bounds_width;
  metrics->text_width = text_width;
  metrics->visible_width = visible_width;
}

static int oc_marquee_next_offset(int offset, int text_width, int visible_width) {
  if (text_width <= visible_width) return 0;
  int limit = text_width - visible_width + MARQUEE_GAP_PX;
  int next = offset + MARQUEE_STEP_PX;
  return next > limit ? 0 : next;
}
#endif

static uint32_t oc_reply_capacity(void) {
  return (uint32_t)REPLY_CAPACITY_BYTES;
}

static uint32_t oc_inbox_capacity(void) {
  return (uint32_t)APP_MESSAGE_INBOX_SIZE;
}

static bool oc_reply_transfer_complete(int expected, int next) {
  return expected > 0 && next == expected;
}

static bool oc_reply_chunk_accepts(int expected, int next, int index) {
  return expected > 0 && index >= 0 && index < expected && index == next;
}

static bool oc_question_complete(int expected, int received, int end_count,
                                 int descriptions, int chunks) {
  return expected <= MAX_CHOICES && expected == end_count &&
         oc_reply_transfer_complete(expected, received) && descriptions == chunks;
}

#ifndef OC_STATUS_ANIMATION_TEST

#include <pebble.h>
#include "list-protocol.h"

typedef struct {
  char id[SESSION_ID_LEN];
  char name[SESSION_NAME_LEN];
  uint8_t flags;
  uint8_t subagent_count;
} Session;

typedef struct {
  char label[CHOICE_LABEL_LEN];
  bool selected;
  bool done;
} Choice;

static Window *s_list_window;
static MenuLayer *s_list_menu;
static Layer *s_footer_layer;
static Session s_sessions[MAX_SESSIONS];
static Session s_incoming[MAX_SESSIONS];
static int s_session_count;
static int s_incoming_count;
static OcLegacyListState s_legacy_list;
#ifndef PBL_PLATFORM_APLITE
static OcListProtocolState s_list_v2;
#endif
static bool s_list_loading = true;
static bool s_have_list;
static bool s_list_visible;
static char s_status_text[48] = "Connecting...";
static int s_spin_frame;
static AppTimer *s_spin_timer;
static AppTimer *s_connect_timer;
static AppTimer *s_open_reply_timer;
static bool s_open_reply_pending;
static uint32_t s_open_reply_token;
static int s_open_reply_attempts;
static bool s_open_reply_notice;
static char s_open_reply_notice_text[48];
static bool s_app_focused = true;
static GFont s_braille_font;

#ifndef PBL_PLATFORM_APLITE
static Window *s_canned_window;
static MenuLayer *s_canned_menu;
static Layer *s_canned_footer;
static char s_canned_replies[MAX_CANNED_REPLIES][CANNED_TEXT_LEN];
static int s_canned_count;
static bool s_canned_loading;
static int s_canned_request_attempts;
static AppTimer *s_canned_timer;
#endif

static Window *s_detail_window;
static Layer *s_header_bg;
static TextLayer *s_detail_header;
static Layer *s_detail_status_layer;
static Layer *s_header_rule;
static ScrollLayer *s_detail_scroll;
static TextLayer *s_detail_text;
static TextLayer *s_question_prompt;
static MenuLayer *s_choice_menu;
static char s_detail_header_text[192];
static char s_detail_session[SESSION_ID_LEN];
static char s_detail_name[SESSION_NAME_LEN];
static char s_detail_message_id[96];
static char s_permission_request_id[128];
static uint8_t s_detail_flags;
static uint8_t s_detail_subagent_count;
static bool s_detail_open;
static bool s_detail_visible;
static bool s_detail_header_single;
static bool s_answer_pending;
static int s_detail_mode = DETAIL_REPLY;
#ifdef PBL_PLATFORM_APLITE
// Aplite leaves the text view before displaying choices and never returns to that
// text. Share the storage without reducing either the reply or choice capacity.
static union {
  Choice choices[MAX_CHOICES];
  char reply[REPLIES_BUFFER_SIZE];
} s_detail_storage;
#define s_choices s_detail_storage.choices
#define s_reply_buffer s_detail_storage.reply
#else
static Choice s_choices[MAX_CHOICES];
static char s_reply_buffer[REPLIES_BUFFER_SIZE];
#endif
static int s_choice_count;
static int s_question_expected;
static bool s_question_multi;
static char s_question_title[128];
static char s_question_field[128];
static char s_question_notice[64];
static char s_question_prompt_text[192];
#ifndef PBL_PLATFORM_APLITE
static char s_question_description[QUESTION_DESCRIPTION_LEN];
static int s_question_description_len;
static int s_question_description_expected;
static int s_question_description_next;
static char s_choice_description[CHOICE_DESCRIPTION_LEN];
static char s_choice_full_label[128];
static int s_answer_detail_choice = -1;
static bool s_choice_description_loading;
static TextLayer *s_answer_label_text;
static TextLayer *s_answer_description_text;
static AppTimer *s_marquee_timer;
static int s_marquee_offset;
static uint32_t s_marquee_text_version;
static OcMarqueeMetrics s_marquee_metrics;
#endif
typedef char reply_buffer_capacity_must_match[
    (sizeof(s_reply_buffer) - 1 == REPLY_CAPACITY_BYTES) ? 1 : -1];
static size_t s_reply_len;
static int s_reply_expected;
static int s_reply_next;
static AppTimer *s_result_timer;

#ifndef PBL_PLATFORM_APLITE
static DictationSession *s_dictation;
static char s_prompt_text[PROMPT_TEXT_MAX];
static size_t s_prompt_len;
static size_t s_prompt_offset;
static int s_prompt_chunks;
static int s_prompt_next;
static int s_prompt_phase;
static uint8_t s_prompt_delivery;
static void detail_show_send_mode(void);
static void start_prompt_upload(void);
static void send_next_prompt_message(void);
static void open_canned_window(void);
static void question_marquee_start(void);
static void question_marquee_stop(void);
static void question_marquee_pause(void);
static void question_marquee_sync(bool reset);
static void question_marquee_restart(void);
static void question_marquee_text_changed(void);
#endif
static bool s_prompt_uploading;
static bool s_send_pending;

static void spinner_tick(void *data);
static void spinner_sync(void);
static void spinner_ensure(void);
static void list_recalc_spinner(void);
static void detail_error(const char *text);
static void detail_select_click(ClickRecognizerRef recognizer, void *context);
static void detail_scroll_click_config(void *context);
static void detail_dictation_long_click(ClickRecognizerRef recognizer, void *context);

static const uint8_t BRAILLE_FRAMES[] = {
  0x0b, 0x19, 0x39, 0x38, 0x3c, 0x34, 0x26, 0x27, 0x07, 0x0f,
};

// The exact ten frames OpenCode's CLI spinner uses: braille U+280B, U+2819, U+2839, U+2838,
// U+283C, U+2834, U+2826, U+2827, U+2807, and U+280F.
static const char *const SPINNER_GLYPHS[] = {
  "\xe2\xa0\x8b", "\xe2\xa0\x99", "\xe2\xa0\xb9", "\xe2\xa0\xb8", "\xe2\xa0\xbc",
  "\xe2\xa0\xb4", "\xe2\xa0\xa6", "\xe2\xa0\xa7", "\xe2\xa0\x87", "\xe2\xa0\x8f",
};

static GColor list_highlight(void) {
  return PBL_IF_COLOR_ELSE(GColorCobaltBlue, GColorBlack);
}

static GColor list_highlight_text(void) {
  return GColorWhite;
}

static GColor muted_text(void) {
  return PBL_IF_COLOR_ELSE(GColorDarkGray, GColorBlack);
}

static GColor line_color(void) {
  return PBL_IF_COLOR_ELSE(GColorLightGray, GColorBlack);
}

static GColor attention_color(void) {
  return PBL_IF_COLOR_ELSE(GColorOrange, GColorBlack);
}

static GColor reason_dot_color(uint8_t flags, bool highlighted) {
#ifdef PBL_COLOR
  if (flags & FLAG_PERMISSION) return GColorRed;
  if (flags & FLAG_QUESTION) return GColorYellow;
  if (flags & FLAG_UNVIEWED) return GColorIslamicGreen;
  return attention_color();
#else
  return highlighted ? GColorWhite : attention_color();
#endif
}

static void draw_reason_dot(GContext *ctx, GPoint center, uint8_t flags, bool highlighted) {
  graphics_context_set_fill_color(ctx, reason_dot_color(flags, highlighted));
  graphics_fill_circle(ctx, center, 3);
#ifdef PBL_COLOR
  if (reason_dot_has_outline(flags)) {
    graphics_context_set_stroke_color(ctx, GColorBlack);
    graphics_draw_circle(ctx, center, 4);
  }
#endif
}
static void copy_clean_n(char *dst, size_t cap, const char *src, size_t length,
                         bool one_line) {
  if (!dst || cap == 0) return;
  dst[0] = '\0';
  if (!src) return;
  size_t out = 0;
  bool space = false;
  for (size_t i = 0; i < length && out + 1 < cap; i++) {
    unsigned char c = (unsigned char)src[i];
    if (one_line && (c == '\n' || c == '\r' || c == '\t')) c = ' ';
    if (c < 0x20 && c != '\n' && c != '\t') continue;
    if (one_line && c == ' ') {
      if (out == 0 || space) continue;
      space = true;
    } else {
      space = false;
    }
    dst[out++] = (char)c;
  }
  while (out > 0 && dst[out - 1] == ' ') out--;
  // The source is UTF-8; do not leave a partial sequence when the destination is too small.
  if (out > 0) {
    size_t start = out - 1;
    while (start > 0 && ((unsigned char)dst[start] & 0xc0) == 0x80) start--;
    unsigned char lead = (unsigned char)dst[start];
    size_t need = (lead & 0x80) == 0 ? 1 :
                  (lead & 0xe0) == 0xc0 ? 2 :
                  (lead & 0xf0) == 0xe0 ? 3 :
                  (lead & 0xf8) == 0xf0 ? 4 : 1;
    if (out - start < need) out = start;
  }
  dst[out] = '\0';
}

static void copy_clean(char *dst, size_t cap, const char *src, bool one_line) {
  copy_clean_n(dst, cap, src, src ? strlen(src) : 0, one_line);
}

static int tuple_int(DictionaryIterator *iter, uint32_t key, int fallback) {
  Tuple *t = dict_find(iter, key);
  if (!t) return fallback;
  if (t->type == TUPLE_INT) return (int)t->value->int32;
  if (t->type == TUPLE_UINT) return (int)t->value->uint32;
  if (t->type == TUPLE_CSTRING) return atoi(t->value->cstring);
  return fallback;
}

#ifndef PBL_PLATFORM_APLITE
static bool tuple_packed_int(DictionaryIterator *iter, uint32_t key, int *value) {
  Tuple *tuple = dict_find(iter, key);
  if (!tuple || !value) return false;
  if (tuple->type == TUPLE_INT) {
    if (tuple->value->int32 < 0) return false;
    *value = (int)tuple->value->int32;
    return true;
  }
  if (tuple->type == TUPLE_UINT) {
    if (tuple->value->uint32 > INT32_MAX) return false;
    *value = (int)tuple->value->uint32;
    return true;
  }
  if (tuple->type == TUPLE_CSTRING) {
    uint32_t parsed;
    if (!oc_list_parse_metadata_text(tuple->value->cstring, tuple->length, &parsed)) {
      return false;
    }
    *value = (int)parsed;
    return true;
  }
  return false;
}
#endif

static const char *tuple_string(DictionaryIterator *iter, uint32_t key, const char *fallback) {
  Tuple *t = dict_find(iter, key);
  if (!t || t->type != TUPLE_CSTRING || t->length == 0) return fallback;
  return t->value->cstring;
}

static bool tuple_present(DictionaryIterator *iter, uint32_t key) {
  return dict_find(iter, key) != NULL;
}

static bool detail_matches(DictionaryIterator *iter) {
  const char *session = tuple_string(iter, MESSAGE_KEY_session_id, NULL);
  return !session || strcmp(session, s_detail_session) == 0;
}

// ---------------------------------------------------------------- braille spinner

static void braille_dot(GContext *ctx, GPoint origin, int dot, int radius) {
  static const int8_t dx[2] = {2, 8};
  static const int8_t dy[3] = {2, 7, 12};
  graphics_fill_circle(ctx, GPoint(origin.x + dx[dot % 2], origin.y + dy[dot / 2]), radius);
}

static void draw_braille(GContext *ctx, GPoint origin, uint8_t bits) {
  for (int dot = 0; dot < 6; dot++) {
    if (!(bits & (1 << dot))) continue;
    braille_dot(ctx, origin, dot, 2);
  }
}

static void draw_spinner(GContext *ctx, GRect frame, GColor color, int frame_index) {
  int index = frame_index % (int)ARRAY_LENGTH(SPINNER_GLYPHS);
  if (s_braille_font) {
    graphics_context_set_text_color(ctx, color);
    graphics_draw_text(ctx, SPINNER_GLYPHS[index], s_braille_font, frame,
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    return;
  }
  GPoint origin = GPoint(frame.origin.x + (frame.size.w - 11) / 2,
                         frame.origin.y + (frame.size.h - 14) / 2);
  graphics_context_set_fill_color(ctx, color);
  draw_braille(ctx, origin, BRAILLE_FRAMES[index]);
}

static void draw_group_count(GContext *ctx, uint8_t count, int icon_x, int center_y,
                             GColor color) {
  if (!count) return;
  char text[4];
  oc_format_group_count(count, text);
  graphics_context_set_text_color(ctx, color);
  graphics_draw_text(ctx, text, fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(oc_group_count_x(count, icon_x), center_y - 8,
                           GROUP_COUNT_WIDTH, 16),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);
}

static void draw_status_indicator(GContext *ctx, uint8_t flags, uint8_t subagent_count,
                                  GRect icon_frame, GColor spinner_color,
                                  bool highlighted, bool fallback_dot) {
  int center_y = icon_frame.size.h / 2;
  draw_group_count(ctx, subagent_count, icon_frame.origin.x, center_y, spinner_color);
  if (flags & (FLAG_PERMISSION | FLAG_QUESTION)) {
    draw_reason_dot(ctx, GPoint(icon_frame.origin.x + icon_frame.size.w / 2, center_y),
                    flags, highlighted);
  } else if (session_shows_spinner(flags)) {
    spinner_ensure();
    GRect spinner_rect = GRect(icon_frame.origin.x,
                               (icon_frame.size.h - SPINNER_BOX_HEIGHT) / 2 + SPINNER_NUDGE,
                               icon_frame.size.w, SPINNER_BOX_HEIGHT);
    draw_spinner(ctx, spinner_rect, spinner_color, s_spin_frame);
  } else if (fallback_dot || (flags & (FLAG_ATTENTION | FLAG_UNVIEWED))) {
    draw_reason_dot(ctx, GPoint(icon_frame.origin.x + icon_frame.size.w / 2, center_y),
                    flags, highlighted);
  }
}

// ---------------------------------------------------------------- session list

static uint16_t list_get_num_sections(MenuLayer *menu_layer, void *data) {
  return 1;
}

static uint16_t list_get_num_rows(MenuLayer *menu_layer, uint16_t section_index, void *data) {
  return s_session_count > 0 ? (uint16_t)s_session_count : 1;
}

static int16_t list_get_cell_height(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  return LIST_ROW_HEIGHT;
}

static void list_draw_empty(GContext *ctx, const Layer *cell_layer) {
  GRect bounds = layer_get_bounds(cell_layer);
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
  graphics_context_set_text_color(ctx, GColorBlack);
  bool no_action = !s_list_loading && strcmp(s_status_text, "No action") == 0;
  const char *title = s_list_loading ? "Connecting..." : (no_action ? "No action" : "No sessions");
  const char *subtitle = s_list_loading ? "Waiting for phone" :
                         (no_action ? "All caught up" : "Start a session");
  graphics_draw_text(ctx, title,
                     fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     GRect(8, 3, bounds.size.w - 16, 22),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
  graphics_context_set_text_color(ctx, muted_text());
  graphics_draw_text(ctx, subtitle,
                     fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(8, 22, bounds.size.w - 16, 16),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void list_draw_row(GContext *ctx, const Layer *cell_layer, MenuIndex *cell_index, void *data) {
  GRect bounds = layer_get_bounds(cell_layer);
  if (s_session_count == 0) {
    list_draw_empty(ctx, cell_layer);
    return;
  }
  if (cell_index->row >= (uint16_t)s_session_count) return;

  Session *session = &s_sessions[cell_index->row];
  bool highlighted = menu_cell_layer_is_highlighted(cell_layer);
  GColor background = highlighted ? list_highlight() : GColorWhite;
  GColor foreground = highlighted ? list_highlight_text() : GColorBlack;

  graphics_context_set_fill_color(ctx, background);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);

  // Status lives on the right: names get the full width when there is nothing to show.
  bool has_status = (session->flags & (FLAG_ATTENTION | FLAG_UNVIEWED |
                                       FLAG_RUNNING | FLAG_SUBAGENTS_RUNNING)) != 0 ||
                     session->subagent_count > 0;
  int name_x = PBL_IF_ROUND_ELSE(32, 6);
  int status_width = 20;
  int status_right = PBL_IF_ROUND_ELSE(38, 8);
  GRect status_rect = GRect(bounds.size.w - status_right - status_width, 0,
                            status_width, bounds.size.h);
  int right_inset = has_status ? (bounds.size.w - status_rect.origin.x + 4) :
                                 PBL_IF_ROUND_ELSE(28, 6);
  right_inset += oc_group_count_slot_width(session->subagent_count);

  // MenuLayer draws visible rows during scroll; spinner_ensure rearms as group rows appear.
  draw_status_indicator(ctx, session->flags, session->subagent_count, status_rect,
                        highlighted ? foreground : muted_text(), highlighted, false);

  graphics_context_set_text_color(ctx, foreground);
  graphics_draw_text(ctx, session->name,
                     fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                     GRect(name_x, 3, bounds.size.w - name_x - right_inset, 32),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);

  if (!highlighted) {
    graphics_context_set_stroke_color(ctx, line_color());
    graphics_draw_line(ctx, GPoint(0, bounds.size.h - 1),
                       GPoint(bounds.size.w, bounds.size.h - 1));
  }
}

static void request_detail(const char *session_id, const char *name, uint8_t flags,
                           uint8_t subagent_count);
static void open_reply_clear(void);
static void open_reply_clear_notice(void);

static void request_list_refresh(void) {
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) == APP_MSG_OK) {
    dict_write_uint8(out, MESSAGE_KEY_req, 1);
    app_message_outbox_send();
  }
}

static void request_clear_completed(const char *session_id) {
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) return;
  dict_write_uint8(out, MESSAGE_KEY_clear_completed, 1);
  dict_write_cstring(out, MESSAGE_KEY_session_id, session_id);
  app_message_outbox_send();
}

static void write_protocol_capabilities(DictionaryIterator *out) {
  // Reply capacity is the usable bytes in s_reply_buffer, not its allocation size. The inbox
  // size is the value actually passed to app_message_open, so both sides cannot drift.
  dict_write_uint32(out, MESSAGE_KEY_reply_cap, oc_reply_capacity());
  dict_write_uint32(out, MESSAGE_KEY_inbox_size, oc_inbox_capacity());
#ifndef PBL_PLATFORM_APLITE
  dict_write_uint8(out, MESSAGE_KEY_list_v2, 1);
#endif
}

static void list_select(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  open_reply_clear();
  open_reply_clear_notice();
  if (s_session_count == 0) {
    request_list_refresh();
    return;
  }
  if (cell_index->row >= (uint16_t)s_session_count) return;
  Session *session = &s_sessions[cell_index->row];
  request_detail(session->id, session->name, session->flags, session->subagent_count);
}

static void list_select_long(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  open_reply_clear();
  open_reply_clear_notice();
  if (s_session_count == 0 || cell_index->row >= (uint16_t)s_session_count) {
    request_list_refresh();
    return;
  }
  Session *session = &s_sessions[cell_index->row];
  // The green completion dot is the one status the list can clear without opening the session.
  // Permission and question dots stay put; they need the detail screen.
  bool completed = (session->flags & FLAG_UNVIEWED) &&
                   !(session->flags & (FLAG_PERMISSION | FLAG_QUESTION));
  if (!completed) {
    request_list_refresh();
    return;
  }

  request_clear_completed(session->id);
  session->flags &= (uint8_t)~(FLAG_UNVIEWED | FLAG_ATTENTION);
  list_recalc_spinner();
  copy_clean(s_status_text, sizeof(s_status_text), "Clearing...", true);
  if (s_list_menu) menu_layer_reload_data(s_list_menu);
  if (s_footer_layer) layer_mark_dirty(s_footer_layer);
}

static void list_selection_changed(MenuLayer *menu_layer, MenuIndex new_index,
                                   MenuIndex old_index, void *data) {
  // The selected row may still be off screen while MenuLayer animates the scroll. Ensure only
  // starts when the current predicate is true; list_draw_row rearms again as rows enter.
  spinner_sync();
}

static void footer_update(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
  graphics_context_set_stroke_color(ctx, line_color());
  graphics_draw_line(ctx, GPoint(0, 0), GPoint(bounds.size.w, 0));
  graphics_context_set_text_color(ctx, muted_text());
  const char *status = s_open_reply_notice ? s_open_reply_notice_text : s_status_text;
  graphics_draw_text(ctx, status, fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(4, 1, bounds.size.w - 8, 16),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void list_window_appear(Window *window) {
  s_list_visible = true;
  spinner_sync();
}

static void list_window_disappear(Window *window) {
  s_list_visible = false;
  spinner_sync();
}

static void list_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);
  s_list_menu = menu_layer_create(GRect(0, 0, bounds.size.w, bounds.size.h - FOOTER_HEIGHT));
  menu_layer_set_callbacks(s_list_menu, NULL, (MenuLayerCallbacks){
    .get_num_sections = list_get_num_sections,
    .get_num_rows = list_get_num_rows,
    .get_cell_height = list_get_cell_height,
    .draw_row = list_draw_row,
    .select_click = list_select,
    .select_long_click = list_select_long,
    .selection_changed = list_selection_changed,
  });
  menu_layer_set_normal_colors(s_list_menu, GColorWhite, GColorBlack);
  menu_layer_set_highlight_colors(s_list_menu, list_highlight(), list_highlight_text());
  menu_layer_set_click_config_onto_window(s_list_menu, window);
  layer_add_child(root, menu_layer_get_layer(s_list_menu));

  s_footer_layer = layer_create(GRect(0, bounds.size.h - FOOTER_HEIGHT, bounds.size.w, FOOTER_HEIGHT));
  layer_set_update_proc(s_footer_layer, footer_update);
  layer_add_child(root, s_footer_layer);
}

static void list_window_unload(Window *window) {
  s_list_visible = false;
  spinner_sync();
  menu_layer_destroy(s_list_menu);
  s_list_menu = NULL;
  layer_destroy(s_footer_layer);
  s_footer_layer = NULL;
}

// ---------------------------------------------------------------- canned replies

#ifndef PBL_PLATFORM_APLITE
static void canned_footer_update(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
  graphics_context_set_stroke_color(ctx, line_color());
  graphics_draw_line(ctx, GPoint(0, 0), GPoint(bounds.size.w, 0));
  graphics_context_set_text_color(ctx, muted_text());
  const char *text = s_canned_loading ? "Loading canned replies..." :
                     s_canned_count > 0 ? "Select to send" : "Add canned replies in settings";
  graphics_draw_text(ctx, text, fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(4, 1, bounds.size.w - 8, 16),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static uint16_t canned_get_num_sections(MenuLayer *menu_layer, void *data) {
  return 1;
}

static uint16_t canned_get_num_rows(MenuLayer *menu_layer, uint16_t section_index, void *data) {
  return s_canned_count > 0 ? (uint16_t)s_canned_count : 1;
}

static int16_t canned_get_cell_height(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  return LIST_ROW_HEIGHT;
}

static void canned_draw_empty(GContext *ctx, const Layer *cell_layer) {
  GRect bounds = layer_get_bounds(cell_layer);
  graphics_context_set_fill_color(ctx, GColorWhite);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
  graphics_context_set_text_color(ctx, GColorBlack);
  graphics_draw_text(ctx, s_canned_loading ? "Loading..." : "No canned replies",
                     fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
                     GRect(8, 3, bounds.size.w - 16, 22),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
  graphics_context_set_text_color(ctx, muted_text());
  graphics_draw_text(ctx, s_canned_loading ? "Waiting for phone" : "Add them in settings",
                     fonts_get_system_font(FONT_KEY_GOTHIC_14),
                     GRect(8, 22, bounds.size.w - 16, 16),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

static void canned_draw_row(GContext *ctx, const Layer *cell_layer, MenuIndex *cell_index,
                            void *data) {
  GRect bounds = layer_get_bounds(cell_layer);
  if (s_canned_count == 0) {
    canned_draw_empty(ctx, cell_layer);
    return;
  }
  if (cell_index->row >= (uint16_t)s_canned_count) return;

  bool highlighted = menu_cell_layer_is_highlighted(cell_layer);
  graphics_context_set_fill_color(ctx, highlighted ? list_highlight() : GColorWhite);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
  graphics_context_set_text_color(ctx, highlighted ? list_highlight_text() : GColorBlack);
  int x = PBL_IF_ROUND_ELSE(32, 6);
  int right = PBL_IF_ROUND_ELSE(28, 6);
  graphics_draw_text(ctx, s_canned_replies[cell_index->row],
                     fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD),
                     GRect(x, 3, bounds.size.w - x - right, 32),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  if (!highlighted) {
    graphics_context_set_stroke_color(ctx, line_color());
    graphics_draw_line(ctx, GPoint(0, bounds.size.h - 1),
                       GPoint(bounds.size.w, bounds.size.h - 1));
  }
}

static bool request_canned_replies(void) {
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) return false;
  dict_write_uint8(out, MESSAGE_KEY_canned_req, 1);
  app_message_outbox_send();
  return true;
}

static void canned_timeout(void *data) {
  s_canned_timer = NULL;
  if (!s_canned_loading) return;
  s_canned_loading = false;
  s_canned_count = 0;
  if (s_canned_menu) menu_layer_reload_data(s_canned_menu);
  if (s_canned_footer) layer_mark_dirty(s_canned_footer);
}

static void canned_request_retry(void *data) {
  s_canned_timer = NULL;
  if (!s_canned_loading) return;
  if (s_canned_request_attempts >= 6) {
    canned_timeout(NULL);
    return;
  }
  s_canned_request_attempts += 1;
  if (request_canned_replies()) {
    s_canned_timer = app_timer_register(10000, canned_timeout, NULL);
  } else {
    s_canned_timer = app_timer_register(500, canned_request_retry, NULL);
  }
}

static void request_canned_with_retry(void) {
  s_canned_request_attempts = 1;
  if (request_canned_replies()) {
    s_canned_timer = app_timer_register(10000, canned_timeout, NULL);
  } else {
    s_canned_timer = app_timer_register(500, canned_request_retry, NULL);
  }
}

static void canned_select(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  if (s_canned_count == 0 || cell_index->row >= (uint16_t)s_canned_count) return;
  if (!s_detail_open || s_detail_mode != DETAIL_REPLY ||
      s_answer_pending || s_send_pending || s_prompt_uploading) return;
  copy_clean(s_prompt_text, sizeof(s_prompt_text),
             s_canned_replies[cell_index->row], true);
  s_prompt_len = strlen(s_prompt_text);
  if (!s_prompt_len) return;
  window_stack_pop(false);
  if (s_detail_flags & FLAG_RUNNING) {
    detail_show_send_mode();
  } else {
    s_prompt_delivery = 0;
    start_prompt_upload();
  }
}

static void canned_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);
  s_canned_menu = menu_layer_create(GRect(0, 0, bounds.size.w, bounds.size.h - FOOTER_HEIGHT));
  menu_layer_set_callbacks(s_canned_menu, NULL, (MenuLayerCallbacks){
    .get_num_sections = canned_get_num_sections,
    .get_num_rows = canned_get_num_rows,
    .get_cell_height = canned_get_cell_height,
    .draw_row = canned_draw_row,
    .select_click = canned_select,
  });
  menu_layer_set_normal_colors(s_canned_menu, GColorWhite, GColorBlack);
  menu_layer_set_highlight_colors(s_canned_menu, list_highlight(), list_highlight_text());
  menu_layer_set_click_config_onto_window(s_canned_menu, window);
  layer_add_child(root, menu_layer_get_layer(s_canned_menu));

  s_canned_footer = layer_create(GRect(0, bounds.size.h - FOOTER_HEIGHT,
                                        bounds.size.w, FOOTER_HEIGHT));
  layer_set_update_proc(s_canned_footer, canned_footer_update);
  layer_add_child(root, s_canned_footer);
}

static void canned_window_unload(Window *window) {
  if (s_canned_timer) {
    app_timer_cancel(s_canned_timer);
    s_canned_timer = NULL;
  }
  menu_layer_destroy(s_canned_menu);
  s_canned_menu = NULL;
  layer_destroy(s_canned_footer);
  s_canned_footer = NULL;
}

static void open_canned_window(void) {
  if (!s_detail_open || s_detail_mode != DETAIL_REPLY ||
      s_answer_pending || s_send_pending || s_prompt_uploading) return;
  if (window_stack_get_top_window() == s_canned_window) return;
  s_canned_count = 0;
  s_canned_loading = true;
  if (s_canned_timer) app_timer_cancel(s_canned_timer);
  window_stack_push(s_canned_window, true);
  request_canned_with_retry();
}
#endif

// ---------------------------------------------------------------- detail header

static void header_rule_update(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  graphics_context_set_fill_color(ctx, line_color());
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
}

static void header_bg_update(Layer *layer, GContext *ctx) {
  GRect bounds = layer_get_bounds(layer);
  graphics_context_set_fill_color(ctx, PBL_IF_COLOR_ELSE(GColorLightGray, GColorWhite));
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
}

static void layout_detail_header(void);

static void set_detail_header(const char *title, const char *subtitle) {
  if (!s_detail_header) return;
  char clean_title[96];
  char clean_sub[64];
  copy_clean(clean_title, sizeof(clean_title), title ? title : "", true);
  copy_clean(clean_sub, sizeof(clean_sub), subtitle ? subtitle : "", true);
  if (clean_sub[0]) {
    snprintf(s_detail_header_text, sizeof(s_detail_header_text), "%s\n%s", clean_title, clean_sub);
    s_detail_header_single = false;
    text_layer_set_overflow_mode(s_detail_header, GTextOverflowModeWordWrap);
  } else {
    snprintf(s_detail_header_text, sizeof(s_detail_header_text), "%s", clean_title);
    s_detail_header_single = true;
    text_layer_set_overflow_mode(s_detail_header, GTextOverflowModeTrailingEllipsis);
  }
  text_layer_set_text(s_detail_header, s_detail_header_text);
  layout_detail_header();
}

static bool detail_status_visible(void) {
  return (s_detail_flags & (FLAG_ATTENTION | FLAG_UNVIEWED | FLAG_RUNNING |
                            FLAG_SUBAGENTS_RUNNING)) != 0 ||
         s_detail_subagent_count > 0;
}

static bool detail_spinner_active(void) {
  return s_detail_open && session_shows_spinner(s_detail_flags);
}

static void detail_status_update(Layer *layer, GContext *ctx) {
  if (!detail_status_visible()) return;
  GRect bounds = layer_get_bounds(layer);
  int icon_x = oc_group_count_slot_width(s_detail_subagent_count);
  GRect icon_frame = GRect(icon_x, 0, 26, bounds.size.h);
  draw_status_indicator(ctx, s_detail_flags, s_detail_subagent_count, icon_frame,
                        GColorBlack, false, true);
}

static void layout_detail_header(void) {
  if (!s_detail_header || !s_detail_status_layer) return;
  Layer *root = window_get_root_layer(s_detail_window);
  GRect bounds = layer_get_bounds(root);
  int pad = PBL_IF_ROUND_ELSE(34, 4);
  int status_width = 26;
  int status_right = PBL_IF_ROUND_ELSE(34, 6);
  bool has_status = detail_status_visible();
  int status_reserve = has_status ? status_width + 4 +
                       oc_group_count_slot_width(s_detail_subagent_count) : 0;
  int text_width = bounds.size.w - pad * 2 - status_reserve;
  int text_y = s_detail_header_single ? (HEADER_HEIGHT - 26) / 2 : HEADER_TOP;
  int text_height = s_detail_header_single ? 26 : HEADER_HEIGHT - HEADER_TOP;
  layer_set_frame(text_layer_get_layer(s_detail_header),
                  GRect(pad, text_y, text_width, text_height));
  int count_reserve = oc_group_count_slot_width(s_detail_subagent_count);
  layer_set_frame(s_detail_status_layer,
                  GRect(bounds.size.w - status_right - status_width - count_reserve, 0,
                        status_width + count_reserve, HEADER_HEIGHT));
  layer_set_hidden(s_detail_status_layer, !has_status);
  layer_mark_dirty(s_detail_status_layer);
}

// ---------------------------------------------------------------- question marquee

#ifndef PBL_PLATFORM_APLITE
static int question_text_x(void) {
  return PBL_IF_ROUND_ELSE(40, 10);
}

static int question_bounds_width(void) {
  if (!s_detail_window) return 0;
  Layer *root = window_get_root_layer(s_detail_window);
  return root ? layer_get_bounds(root).size.w : 0;
}

static int question_text_width(void) {
  int bounds = question_bounds_width();
  return bounds > 0 ? bounds - question_text_x() - 8 : 0;
}

static GSize text_size(const char *text, GFont font, int width, bool wrap) {
  return graphics_text_layout_get_content_size(
      text && text[0] ? text : " ",
      font,
      GRect(0, 0, width, 1000),
      wrap ? GTextOverflowModeWordWrap : GTextOverflowModeTrailingEllipsis,
      GTextAlignmentLeft);
}

static const char *question_row_text(void) {
  if (s_question_description[0]) return s_question_description;
  if (s_question_description_expected > 0) return "Loading question...";
  if (s_question_field[0]) return s_question_field;
  return s_question_title[0] ? s_question_title : "Question";
}

static const OcMarqueeMetrics *question_marquee_metrics(void) {
  int bounds_width = question_bounds_width();
  if (!oc_marquee_metrics_match(&s_marquee_metrics, s_marquee_text_version, bounds_width)) {
    int text_width = bounds_width > 0 ?
        text_size(question_row_text(), fonts_get_system_font(FONT_KEY_GOTHIC_18),
                  8192, false).w : 0;
    oc_marquee_metrics_store(&s_marquee_metrics, s_marquee_text_version, bounds_width,
                             text_width, question_text_width());
  }
  return &s_marquee_metrics;
}

static bool question_marquee_selected(void) {
  return s_choice_menu && menu_layer_get_selected_index(s_choice_menu).row == 0;
}

static bool question_marquee_surface_visible(void) {
  OcMarqueeVisibility state = {
    .app_focused = s_app_focused,
    .detail_visible = s_detail_open && s_detail_visible && s_choice_menu &&
                      s_detail_mode == DETAIL_QUESTION,
    .detail_on_top = window_stack_get_top_window() == s_detail_window,
    .question_mode = s_detail_mode == DETAIL_QUESTION,
    .question_selected = question_marquee_selected(),
  };
  return oc_marquee_should_run(&state);
}

static void question_marquee_pause(void) {
  if (s_marquee_timer) {
    app_timer_cancel(s_marquee_timer);
    s_marquee_timer = NULL;
  }
}

static void question_marquee_tick(void *data) {
  s_marquee_timer = NULL;
  if (!question_marquee_surface_visible()) return;
  if (!question_marquee_selected()) {
    s_marquee_offset = 0;
    return;
  }
  const OcMarqueeMetrics *metrics = oc_marquee_metrics_cached(
      &s_marquee_metrics, s_marquee_text_version, question_bounds_width());
  // Measurement/invalidation happens on text, appear, and draw paths, never in this 80ms tick.
  if (!metrics) return;
  if (metrics->text_width <= metrics->visible_width) {
    s_marquee_offset = 0;
    return;
  }
  s_marquee_offset = oc_marquee_next_offset(s_marquee_offset, metrics->text_width,
                                            metrics->visible_width);
  layer_mark_dirty(menu_layer_get_layer(s_choice_menu));
  s_marquee_timer = app_timer_register(MARQUEE_INTERVAL_MS, question_marquee_tick, NULL);
}

static void question_marquee_stop(void) {
  question_marquee_pause();
  s_marquee_offset = 0;
}

static void question_marquee_sync(bool reset) {
  if (reset) {
    question_marquee_pause();
    s_marquee_offset = 0;
  }
  if (!question_marquee_surface_visible() || !question_marquee_selected()) {
    if (!question_marquee_selected()) s_marquee_offset = 0;
    question_marquee_pause();
    return;
  }
  const OcMarqueeMetrics *metrics = question_marquee_metrics();
  if (metrics->text_width <= metrics->visible_width) {
    s_marquee_offset = 0;
    question_marquee_pause();
    return;
  }
  int limit = metrics->text_width - metrics->visible_width + MARQUEE_GAP_PX;
  if (s_marquee_offset > limit) s_marquee_offset = 0;
  if (!s_marquee_timer) {
    s_marquee_timer = app_timer_register(MARQUEE_INTERVAL_MS, question_marquee_tick, NULL);
  }
}

static void question_marquee_start(void) {
  question_marquee_sync(false);
}

static void question_marquee_restart(void) {
  s_marquee_text_version++;
  oc_marquee_metrics_clear(&s_marquee_metrics);
  question_marquee_sync(true);
}

static void question_marquee_text_changed(void) {
  // A description can arrive in several chunks. Re-measure now, outside the tick, but keep the
  // current offset and timer so the line does not jump back to the start for every chunk.
  s_marquee_text_version++;
  oc_marquee_metrics_clear(&s_marquee_metrics);
  question_marquee_sync(false);
}
#endif

// ---------------------------------------------------------------- detail: reply

static void show_reply_text(const char *text) {
  if (!s_detail_text || !s_detail_scroll) return;
  layer_set_hidden(text_layer_get_layer(s_detail_text), false);
  if (s_detail_window) {
    Layer *root = window_get_root_layer(s_detail_window);
    GRect bounds = layer_get_bounds(root);
    int body_pad = PBL_IF_ROUND_ELSE(22, 4);
    layer_set_frame(text_layer_get_layer(s_detail_text),
                    GRect(body_pad, 4, bounds.size.w - body_pad * 2, 5000));
  }
  text_layer_set_text(s_detail_text, text && text[0] ? text : "Nothing to show.");
  GRect frame = layer_get_frame(scroll_layer_get_layer(s_detail_scroll));
  GSize content = text_layer_get_content_size(s_detail_text);
  if (content.h < frame.size.h) content.h = frame.size.h;
  scroll_layer_set_content_size(s_detail_scroll, GSize(frame.size.w, content.h + 10));
  scroll_layer_set_content_offset(s_detail_scroll, GPoint(0, 0), false);
}

static void show_incoming_text(const char *text) {
  if (!text || !text[0]) {
    show_reply_text("Nothing to show.");
    return;
  }
  if (text >= s_reply_buffer && text < s_reply_buffer + sizeof(s_reply_buffer)) {
    show_reply_text(text);
    return;
  }
  copy_clean(s_reply_buffer, sizeof(s_reply_buffer), text, false);
  s_reply_len = strlen(s_reply_buffer);
  show_reply_text(s_reply_buffer);
}

#ifndef PBL_PLATFORM_APLITE
static void detail_hide_answer_layers(void) {
  if (s_answer_label_text) layer_set_hidden(text_layer_get_layer(s_answer_label_text), true);
  if (s_answer_description_text) layer_set_hidden(text_layer_get_layer(s_answer_description_text), true);
}
#endif

static void detail_scroll_frame(bool below_prompt) {
  if (!s_detail_window || !s_detail_scroll) return;
  Layer *root = window_get_root_layer(s_detail_window);
  GRect bounds = layer_get_bounds(root);
  int top = DETAIL_BODY_Y + (below_prompt ? QUESTION_PROMPT_HEIGHT : 0);
  scroll_layer_set_frame(s_detail_scroll,
                         GRect(0, top, bounds.size.w, bounds.size.h - top));
}

static void detail_show_reply_mode(void) {
#ifdef PBL_PLATFORM_APLITE
  s_choice_count = 0;
#endif
#ifndef PBL_PLATFORM_APLITE
  question_marquee_stop();
  s_answer_detail_choice = -1;
  s_choice_description[0] = '\0';
  s_choice_full_label[0] = '\0';
  s_choice_description_loading = false;
  detail_hide_answer_layers();
#endif
  s_detail_mode = DETAIL_REPLY;
  detail_scroll_frame(false);
  layer_set_hidden(text_layer_get_layer(s_detail_header), false);
  layer_set_hidden(text_layer_get_layer(s_question_prompt), true);
  layer_set_hidden(scroll_layer_get_layer(s_detail_scroll), false);
  layer_set_hidden(menu_layer_get_layer(s_choice_menu), true);
  scroll_layer_set_click_config_onto_window(s_detail_scroll, s_detail_window);
}

static void detail_show_question_mode(void) {
  s_detail_mode = DETAIL_QUESTION;
  layer_set_hidden(text_layer_get_layer(s_detail_header), false);
  layer_set_hidden(text_layer_get_layer(s_question_prompt), false);
  layer_set_hidden(scroll_layer_get_layer(s_detail_scroll), true);
  layer_set_hidden(menu_layer_get_layer(s_choice_menu), false);
  menu_layer_set_click_config_onto_window(s_choice_menu, s_detail_window);
  if (s_choice_menu) menu_layer_reload_data(s_choice_menu);
#ifndef PBL_PLATFORM_APLITE
  detail_hide_answer_layers();
  s_answer_detail_choice = -1;
  question_marquee_restart();
#endif
}

#ifndef PBL_PLATFORM_APLITE
static void detail_show_question_text_mode(void) {
  s_detail_mode = DETAIL_QUESTION_TEXT;
  question_marquee_stop();
  detail_hide_answer_layers();
  s_answer_detail_choice = -1;
  s_choice_description[0] = '\0';
  s_choice_full_label[0] = '\0';
  s_choice_description_loading = false;
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  layer_set_hidden(text_layer_get_layer(s_detail_header), false);
  layer_set_hidden(text_layer_get_layer(s_question_prompt), false);
  layer_set_hidden(menu_layer_get_layer(s_choice_menu), true);
  detail_scroll_frame(true);
  layer_set_hidden(scroll_layer_get_layer(s_detail_scroll), false);
  scroll_layer_set_click_config_onto_window(s_detail_scroll, s_detail_window);
  show_reply_text(question_row_text());
}
#endif

static void cancel_result_timer(void) {
  if (s_result_timer) app_timer_cancel(s_result_timer);
  s_result_timer = NULL;
}

static void detail_error(const char *text) {
  cancel_result_timer();
  s_reply_expected = 0;
  s_answer_pending = false;
  s_send_pending = false;
  s_prompt_uploading = false;
  if (!s_detail_open) return;
  detail_show_reply_mode();
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  show_reply_text(text);
}

static void action_timeout(void *data) {
  s_result_timer = NULL;
  detail_error(s_answer_pending || s_send_pending ?
               "Outcome unknown. Check OpenCode before retrying." : "Question incomplete.");
}

static void await_result(void) {
  cancel_result_timer();
  s_result_timer = app_timer_register(45000, action_timeout, NULL);
  if (!s_result_timer) action_timeout(NULL);
}

static void send_action(void) {
  if (app_message_outbox_send() == APP_MSG_OK) await_result();
  else detail_error("Could not send.");
}

#ifndef PBL_PLATFORM_APLITE
static void detail_show_send_mode(void) {
  s_detail_mode = DETAIL_SEND;
  question_marquee_stop();
  detail_hide_answer_layers();
  s_answer_detail_choice = -1;
  s_answer_pending = false;
  s_question_multi = false;
  s_choice_count = 2;
  copy_clean(s_choices[0].label, sizeof(s_choices[0].label), "Queue after run", true);
  copy_clean(s_choices[1].label, sizeof(s_choices[1].label), "Steer active run", true);
  s_choices[0].selected = false;
  s_choices[1].selected = false;
  s_choices[0].done = false;
  s_choices[1].done = false;
  text_layer_set_text(s_question_prompt, "Send reply");
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  layer_set_hidden(text_layer_get_layer(s_detail_header), false);
  layer_set_hidden(text_layer_get_layer(s_question_prompt), false);
  layer_set_hidden(scroll_layer_get_layer(s_detail_scroll), true);
  layer_set_hidden(menu_layer_get_layer(s_choice_menu), false);
  menu_layer_set_click_config_onto_window(s_choice_menu, s_detail_window);
  if (s_choice_menu) menu_layer_reload_data(s_choice_menu);
}
#endif

static void detail_show_permission_mode(void) {
  s_detail_mode = DETAIL_PERMISSION;
  s_answer_pending = false;
  detail_scroll_frame(false);
#ifndef PBL_PLATFORM_APLITE
  detail_hide_answer_layers();
#endif
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  layer_set_hidden(text_layer_get_layer(s_detail_header), false);
  layer_set_hidden(text_layer_get_layer(s_question_prompt), true);
  layer_set_hidden(scroll_layer_get_layer(s_detail_scroll), false);
  layer_set_hidden(menu_layer_get_layer(s_choice_menu), true);
  scroll_layer_set_click_config_onto_window(s_detail_scroll, s_detail_window);
}

static void detail_show_permission_decision(void) {
  s_detail_mode = DETAIL_PERMISSION_DECISION;
  text_layer_set_text(s_detail_text, "");
#ifndef PBL_PLATFORM_APLITE
  question_marquee_stop();
  detail_hide_answer_layers();
  s_answer_detail_choice = -1;
#endif
  s_answer_pending = false;
  s_question_multi = false;
  s_choice_count = 2;
  copy_clean(s_choices[0].label, sizeof(s_choices[0].label), "Reject", true);
  copy_clean(s_choices[1].label, sizeof(s_choices[1].label), "Approve once", true);
  s_choices[0].selected = false;
  s_choices[1].selected = false;
  s_choices[0].done = false;
  s_choices[1].done = false;
  text_layer_set_text(s_question_prompt, "Approve permission?");
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  layer_set_hidden(text_layer_get_layer(s_detail_header), false);
  layer_set_hidden(text_layer_get_layer(s_question_prompt), false);
  layer_set_hidden(scroll_layer_get_layer(s_detail_scroll), true);
  layer_set_hidden(menu_layer_get_layer(s_choice_menu), false);
  menu_layer_set_click_config_onto_window(s_choice_menu, s_detail_window);
  if (s_choice_menu) menu_layer_reload_data(s_choice_menu);
}

#ifndef PBL_PLATFORM_APLITE
static void detail_question_back_click(ClickRecognizerRef recognizer, void *context) {
  if (s_detail_mode == DETAIL_QUESTION_TEXT || s_detail_mode == DETAIL_ANSWER_TEXT) {
    detail_show_question_mode();
  }
}
#endif

static void detail_scroll_click_config(void *context) {
  window_single_click_subscribe(BUTTON_ID_SELECT, detail_select_click);
  // Start dictation as soon as the long-press threshold is reached, without waiting for release.
  window_long_click_subscribe(BUTTON_ID_SELECT, 500, detail_dictation_long_click, NULL);
#ifndef PBL_PLATFORM_APLITE
  if (s_detail_mode == DETAIL_QUESTION_TEXT || s_detail_mode == DETAIL_ANSWER_TEXT) {
    window_single_click_subscribe(BUTTON_ID_BACK, detail_question_back_click);
  }
#endif
}

static void detail_dictation_long_click(ClickRecognizerRef recognizer, void *context) {
  if (s_detail_mode != DETAIL_REPLY ||
      s_answer_pending || s_send_pending || s_prompt_uploading) return;
#ifdef PBL_PLATFORM_APLITE
  detail_error("Dictation is not available on this watch.");
#else
  if (!s_dictation) {
    detail_error("Dictation is not available on this watch.");
    return;
  }
  DictationSessionStatus status = dictation_session_start(s_dictation);
  if (status != DictationSessionStatusSuccess) {
    detail_error("Could not start dictation. Check the phone connection.");
  }
#endif
}

static void detail_select_click(ClickRecognizerRef recognizer, void *context) {
  if (s_answer_pending || s_send_pending || s_prompt_uploading) return;
#ifndef PBL_PLATFORM_APLITE
  if (s_detail_mode == DETAIL_QUESTION_TEXT || s_detail_mode == DETAIL_ANSWER_TEXT) {
    detail_show_question_mode();
    return;
  }
#endif
  if (s_detail_mode == DETAIL_PERMISSION) {
    detail_show_permission_decision();
    return;
  }
  if (s_detail_mode != DETAIL_REPLY) return;
#ifndef PBL_PLATFORM_APLITE
  open_canned_window();
#else
  detail_error("Canned replies are not available on this watch.");
#endif
}

// ---------------------------------------------------------------- detail: question

#ifndef PBL_PLATFORM_APLITE
static bool choices_question_mode(void) {
  return s_detail_mode == DETAIL_QUESTION;
}

static int choices_base_row(void) {
  return choices_question_mode() ? 1 : 0;
}

static int choice_text_x(bool multi) {
  if (!multi) return PBL_IF_ROUND_ELSE(48, 10);
  return PBL_IF_ROUND_ELSE(44, 9) + 23;
}

static GColor choice_subtext_color(bool highlighted) {
#ifdef PBL_COLOR
  return highlighted ? GColorLightGray : GColorDarkGray;
#else
  return highlighted ? GColorWhite : GColorBlack;
#endif
}

static uint16_t choices_get_num_sections(MenuLayer *menu_layer, void *data) {
  return 1;
}

static uint16_t choices_get_num_rows(MenuLayer *menu_layer, uint16_t section_index, void *data) {
  int rows = s_choice_count + choices_base_row();
  return rows > 0 ? (uint16_t)rows : 1;
}

static int16_t choices_get_cell_height(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  return choices_question_mode() && cell_index->row == 0 ? QUESTION_ROW_HEIGHT : CHOICE_ROW_HEIGHT;
}

static void draw_question_row(GContext *ctx, const Layer *cell_layer, GRect bounds, bool highlighted) {
  // A bounds change invalidates cached widths; refresh outside the periodic timer callback.
  question_marquee_sync(false);
  GColor fg = highlighted ? list_highlight_text() : GColorBlack;
  graphics_context_set_text_color(ctx, fg);
  int x = question_text_x();
  int width = bounds.size.w - x - 8;
  int offset = highlighted ? s_marquee_offset : 0;
  graphics_draw_text(ctx, question_row_text(),
                     fonts_get_system_font(FONT_KEY_GOTHIC_18),
                     GRect(x - offset, 7, width + offset, 26),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
  // Hide the part of the scrolling line that would spill into the left margin.
  graphics_context_set_fill_color(ctx, highlighted ? list_highlight() : GColorWhite);
  graphics_fill_rect(ctx, GRect(0, 0, x, bounds.size.h), 0, GCornerNone);
}

static void draw_choice_row(GContext *ctx, const Layer *cell_layer, GRect bounds, int index,
                            bool highlighted) {
  GColor fg = highlighted ? list_highlight_text() : GColorBlack;
  int text_x = choice_text_x(s_question_multi);
  if (s_question_multi) {
    int box_x = PBL_IF_ROUND_ELSE(44, 9);
    if (!s_choices[index].done) {
      GRect box = GRect(box_x, 12, 14, 14);
      graphics_context_set_stroke_color(ctx, fg);
      graphics_draw_rect(ctx, box);
      if (s_choices[index].selected) {
        graphics_context_set_fill_color(ctx, fg);
        graphics_fill_rect(ctx, GRect(box_x + 3, 15, 8, 8), 0, GCornerNone);
      }
    }
  }

  graphics_context_set_text_color(ctx, fg);
  graphics_draw_text(ctx, s_choices[index].label,
                     fonts_get_system_font(FONT_KEY_GOTHIC_18),
                     GRect(text_x, 7, bounds.size.w - text_x - 8, 26),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

static void choices_draw_row(GContext *ctx, const Layer *cell_layer, MenuIndex *cell_index, void *data) {
  GRect bounds = layer_get_bounds(cell_layer);
  bool highlighted = menu_cell_layer_is_highlighted(cell_layer);
  graphics_context_set_fill_color(ctx, highlighted ? list_highlight() : GColorWhite);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);

  if (choices_question_mode() && cell_index->row == 0) {
    draw_question_row(ctx, cell_layer, bounds, highlighted);
    return;
  }
  if (s_choice_count == 0) {
    graphics_context_set_text_color(ctx, highlighted ? list_highlight_text() : GColorBlack);
    graphics_draw_text(ctx, s_answer_pending ? "Sending..." : "No choices",
                       fonts_get_system_font(FONT_KEY_GOTHIC_18),
                       GRect(10, 8, bounds.size.w - 20, 24),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
    return;
  }
  int index = (int)cell_index->row - choices_base_row();
  if (index < 0 || index >= s_choice_count) return;
  draw_choice_row(ctx, cell_layer, bounds, index, highlighted);
}
#else
static uint16_t choices_get_num_sections(MenuLayer *menu_layer, void *data) {
  return 1;
}

static uint16_t choices_get_num_rows(MenuLayer *menu_layer, uint16_t section_index, void *data) {
  return s_choice_count > 0 ? (uint16_t)s_choice_count : 1;
}

static int16_t choices_get_cell_height(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  return 40;
}

static void choices_draw_row(GContext *ctx, const Layer *cell_layer, MenuIndex *cell_index, void *data) {
  GRect bounds = layer_get_bounds(cell_layer);
  bool highlighted = menu_cell_layer_is_highlighted(cell_layer);
  graphics_context_set_fill_color(ctx, highlighted ? list_highlight() : GColorWhite);
  graphics_fill_rect(ctx, bounds, 0, GCornerNone);
  GColor fg = highlighted ? list_highlight_text() : GColorBlack;
  graphics_context_set_text_color(ctx, fg);
  if (s_choice_count == 0) {
    graphics_draw_text(ctx, s_answer_pending ? "Sending..." : "No choices",
                       fonts_get_system_font(FONT_KEY_GOTHIC_18),
                       GRect(10, 8, bounds.size.w - 20, 24),
                       GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
    return;
  }
  if (cell_index->row >= (uint16_t)s_choice_count) return;
  int text_x = PBL_IF_ROUND_ELSE(48, 10);
  if (s_question_multi) {
    int box_x = PBL_IF_ROUND_ELSE(44, 9);
    if (!s_choices[cell_index->row].done) {
      GRect box = GRect(box_x, 12, 14, 14);
      graphics_context_set_stroke_color(ctx, fg);
      graphics_draw_rect(ctx, box);
      if (s_choices[cell_index->row].selected) {
        graphics_context_set_fill_color(ctx, fg);
        graphics_fill_rect(ctx, GRect(box_x + 3, 15, 8, 8), 0, GCornerNone);
      }
    }
    text_x = box_x + 23;
  }
  graphics_draw_text(ctx, s_choices[cell_index->row].label,
                     fonts_get_system_font(FONT_KEY_GOTHIC_18),
                     GRect(text_x, 7, bounds.size.w - text_x - 8, 26),
                     GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}
#endif

static void send_answer(int index) {
  if (s_answer_pending || index < 0 || index >= s_choice_count) return;
  s_answer_pending = true;
  menu_layer_reload_data(s_choice_menu);

  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) == APP_MSG_OK) {
    dict_write_uint8(out, MESSAGE_KEY_answer_req, 1);
    dict_write_cstring(out, MESSAGE_KEY_session_id, s_detail_session);
    dict_write_uint8(out, MESSAGE_KEY_choice_index, (uint8_t)index);
    send_action();
  } else {
    detail_error("Could not send.");
  }
}

static void send_permission_decision(int row) {
  if (s_answer_pending) return;
  if (!s_permission_request_id[0]) {
    detail_error("Permission request is no longer available.");
    return;
  }
  s_answer_pending = true;
  detail_show_reply_mode();
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  show_reply_text(row == 1 ? "Approving permission..." : "Rejecting permission...");

  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) {
    detail_error("Could not send.");
    return;
  }
  dict_write_uint8(out, MESSAGE_KEY_permission_decision, 1);
  dict_write_cstring(out, MESSAGE_KEY_session_id, s_detail_session);
  dict_write_cstring(out, MESSAGE_KEY_permission_request_id, s_permission_request_id);
  dict_write_uint8(out, MESSAGE_KEY_permission_choice, (uint8_t)(row == 1 ? 0 : 1));
  send_action();
}

#ifndef PBL_PLATFORM_APLITE
static void layout_answer_detail(bool reset_offset) {
  if (!s_detail_scroll || !s_detail_text || !s_answer_label_text || !s_answer_description_text) return;
  if (s_answer_detail_choice < 0 || s_answer_detail_choice >= s_choice_count) return;
  Layer *root = window_get_root_layer(s_detail_window);
  GRect bounds = layer_get_bounds(root);
  int pad = PBL_IF_ROUND_ELSE(22, 4);
  int width = bounds.size.w - pad * 2;
  int y = 4;

  layer_set_hidden(text_layer_get_layer(s_detail_text), true);

  const char *label = s_choice_full_label[0] ? s_choice_full_label :
                      s_choices[s_answer_detail_choice].label;
  text_layer_set_text(s_answer_label_text, label);
  GSize a = text_size(label, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD), width, true);
  layer_set_frame(text_layer_get_layer(s_answer_label_text), GRect(pad, y, width, a.h + 2));
  layer_set_hidden(text_layer_get_layer(s_answer_label_text), false);
  y += a.h + 4;

  const char *description = s_choice_description[0] ? s_choice_description :
                            s_choice_description_loading ? "Loading description..." : "No description.";
  text_layer_set_text(s_answer_description_text, description);
  GSize d = text_size(description, fonts_get_system_font(FONT_KEY_GOTHIC_14), width, true);
  layer_set_frame(text_layer_get_layer(s_answer_description_text), GRect(pad, y, width, d.h + 2));
  layer_set_hidden(text_layer_get_layer(s_answer_description_text), false);
  y += d.h + 8;

  scroll_layer_set_content_size(s_detail_scroll, GSize(bounds.size.w, y));
  if (reset_offset) {
    scroll_layer_set_content_offset(s_detail_scroll, GPoint(0, 0), false);
  } else {
    scroll_layer_set_content_offset(s_detail_scroll,
                                    scroll_layer_get_content_offset(s_detail_scroll), false);
  }
}

static void request_choice_detail(int index) {
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) {
    s_choice_description_loading = false;
    if (s_detail_mode == DETAIL_ANSWER_TEXT) {
      layout_answer_detail(false);
    } else if (s_choice_menu) {
      menu_layer_reload_data(s_choice_menu);
    }
    return;
  }
  dict_write_uint8(out, MESSAGE_KEY_choice_detail_req, 1);
  dict_write_cstring(out, MESSAGE_KEY_session_id, s_detail_session);
  dict_write_uint8(out, MESSAGE_KEY_choice_index, (uint8_t)index);
  app_message_outbox_send();
}

static void detail_show_answer_text_mode(int index) {
  if (index < 0 || index >= s_choice_count) return;
  s_detail_mode = DETAIL_ANSWER_TEXT;
  question_marquee_stop();
  s_answer_detail_choice = index;
  s_choice_description[0] = '\0';
  s_choice_full_label[0] = '\0';
  s_choice_description_loading = true;
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  layer_set_hidden(text_layer_get_layer(s_detail_header), false);
  layer_set_hidden(text_layer_get_layer(s_question_prompt), true);
  layer_set_hidden(menu_layer_get_layer(s_choice_menu), true);
  detail_scroll_frame(false);
  layer_set_hidden(scroll_layer_get_layer(s_detail_scroll), false);
  scroll_layer_set_click_config_onto_window(s_detail_scroll, s_detail_window);
  layout_answer_detail(true);
  request_choice_detail(index);
}

static void choices_select(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  if (choices_question_mode() && cell_index->row == 0) return;
  if (s_choice_count == 0) return;
  int index = (int)cell_index->row - choices_base_row();
  if (index < 0 || index >= s_choice_count) return;
  if (s_detail_mode == DETAIL_PERMISSION_DECISION) {
    send_permission_decision(index);
    return;
  }
#ifndef PBL_PLATFORM_APLITE
  if (s_detail_mode == DETAIL_SEND) {
    s_prompt_delivery = (uint8_t)index;
    start_prompt_upload();
    return;
  }
#endif
  send_answer(index);
}

static void choices_select_long(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  if (!choices_question_mode() || !s_choice_count || s_answer_pending) return;
  if (cell_index->row == 0) {
    detail_show_question_text_mode();
    return;
  }
  detail_show_answer_text_mode((int)cell_index->row - 1);
}

static void choices_selection_changed(MenuLayer *menu_layer, MenuIndex new_index,
                                     MenuIndex old_index, void *data) {
  if (choices_question_mode() && new_index.row == 0) {
    question_marquee_start();
  } else {
    question_marquee_stop();
  }
}
#else
static void choices_select(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
  if (s_choice_count == 0) return;
  if (cell_index->row >= (uint16_t)s_choice_count) return;
  if (s_detail_mode == DETAIL_PERMISSION_DECISION) {
    send_permission_decision(cell_index->row);
    return;
  }
#ifndef PBL_PLATFORM_APLITE
  if (s_detail_mode == DETAIL_SEND) {
    s_prompt_delivery = (uint8_t)cell_index->row;
    start_prompt_upload();
    return;
  }
#endif
  send_answer(cell_index->row);
}

static void choices_select_long(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
}

static void choices_selection_changed(MenuLayer *menu_layer, MenuIndex new_index,
                                     MenuIndex old_index, void *data) {
}
#endif

static void result_pop(void *data) {
  s_result_timer = NULL;
  if (window_stack_get_top_window() == s_detail_window) {
    window_stack_pop(true);
  }
}

static void detail_window_appear(Window *window) {
  s_detail_visible = true;
  spinner_sync();
#ifndef PBL_PLATFORM_APLITE
  question_marquee_sync(false);
#endif
}

static void detail_window_disappear(Window *window) {
  s_detail_visible = false;
  spinner_sync();
#ifndef PBL_PLATFORM_APLITE
  question_marquee_pause();
#endif
}

static void detail_window_load(Window *window) {
  Layer *root = window_get_root_layer(window);
  GRect bounds = layer_get_bounds(root);

  s_header_bg = layer_create(GRect(0, 0, bounds.size.w, HEADER_HEIGHT));
  layer_set_update_proc(s_header_bg, header_bg_update);
  layer_add_child(root, s_header_bg);

  int header_pad = PBL_IF_ROUND_ELSE(34, 4);
  s_detail_header = text_layer_create(GRect(header_pad, HEADER_TOP,
                                             bounds.size.w - header_pad * 2,
                                             HEADER_HEIGHT - HEADER_TOP));
  text_layer_set_background_color(s_detail_header, GColorClear);
  text_layer_set_text_color(s_detail_header, GColorBlack);
  text_layer_set_font(s_detail_header, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD));
  text_layer_set_overflow_mode(s_detail_header, GTextOverflowModeWordWrap);
  text_layer_set_text_alignment(s_detail_header, GTextAlignmentLeft);
  layer_add_child(root, text_layer_get_layer(s_detail_header));

  s_detail_status_layer = layer_create(GRect(bounds.size.w - 32, 0, 26, HEADER_HEIGHT));
  layer_set_update_proc(s_detail_status_layer, detail_status_update);
  layer_add_child(root, s_detail_status_layer);

  s_header_rule = layer_create(GRect(0, HEADER_HEIGHT - 1, bounds.size.w, 1));
  layer_set_update_proc(s_header_rule, header_rule_update);
  layer_add_child(root, s_header_rule);

  s_detail_scroll = scroll_layer_create(GRect(0, DETAIL_BODY_Y, bounds.size.w,
                                               bounds.size.h - DETAIL_BODY_Y));
  scroll_layer_set_shadow_hidden(s_detail_scroll, true);
  scroll_layer_set_callbacks(s_detail_scroll, (ScrollLayerCallbacks){
    .click_config_provider = detail_scroll_click_config,
  });
  int body_pad = PBL_IF_ROUND_ELSE(22, 4);
  s_detail_text = text_layer_create(GRect(body_pad, 4, bounds.size.w - body_pad * 2, 5000));
  text_layer_set_font(s_detail_text, fonts_get_system_font(FONT_KEY_GOTHIC_18));
  text_layer_set_text_color(s_detail_text, GColorBlack);
  text_layer_set_background_color(s_detail_text, GColorClear);
  text_layer_set_overflow_mode(s_detail_text, GTextOverflowModeWordWrap);
  scroll_layer_add_child(s_detail_scroll, text_layer_get_layer(s_detail_text));
#ifndef PBL_PLATFORM_APLITE
  s_answer_label_text = text_layer_create(GRect(body_pad, 0, bounds.size.w - body_pad * 2, 0));
  text_layer_set_font(s_answer_label_text, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD));
  text_layer_set_text_color(s_answer_label_text, GColorBlack);
  text_layer_set_background_color(s_answer_label_text, GColorClear);
  text_layer_set_overflow_mode(s_answer_label_text, GTextOverflowModeWordWrap);
  layer_set_hidden(text_layer_get_layer(s_answer_label_text), true);
  scroll_layer_add_child(s_detail_scroll, text_layer_get_layer(s_answer_label_text));

  s_answer_description_text = text_layer_create(GRect(body_pad, 0, bounds.size.w - body_pad * 2, 0));
  text_layer_set_font(s_answer_description_text, fonts_get_system_font(FONT_KEY_GOTHIC_14));
  text_layer_set_text_color(s_answer_description_text, choice_subtext_color(false));
  text_layer_set_background_color(s_answer_description_text, GColorClear);
  text_layer_set_overflow_mode(s_answer_description_text, GTextOverflowModeWordWrap);
  layer_set_hidden(text_layer_get_layer(s_answer_description_text), true);
  scroll_layer_add_child(s_detail_scroll, text_layer_get_layer(s_answer_description_text));
#endif
  layer_add_child(root, scroll_layer_get_layer(s_detail_scroll));

  s_question_prompt = text_layer_create(GRect(body_pad, DETAIL_BODY_Y,
                                                bounds.size.w - body_pad * 2,
                                                QUESTION_PROMPT_HEIGHT - 4));
  text_layer_set_font(s_question_prompt, fonts_get_system_font(FONT_KEY_GOTHIC_18));
  text_layer_set_text_color(s_question_prompt, GColorBlack);
  text_layer_set_background_color(s_question_prompt, GColorClear);
  text_layer_set_overflow_mode(s_question_prompt, GTextOverflowModeTrailingEllipsis);
  layer_add_child(root, text_layer_get_layer(s_question_prompt));

  s_choice_menu = menu_layer_create(GRect(0, DETAIL_BODY_Y + QUESTION_PROMPT_HEIGHT,
                                           bounds.size.w,
                                           bounds.size.h - DETAIL_BODY_Y - QUESTION_PROMPT_HEIGHT));
  menu_layer_set_callbacks(s_choice_menu, NULL, (MenuLayerCallbacks){
    .get_num_sections = choices_get_num_sections,
    .get_num_rows = choices_get_num_rows,
    .get_cell_height = choices_get_cell_height,
    .draw_row = choices_draw_row,
    .select_click = choices_select,
    .select_long_click = choices_select_long,
    .selection_changed = choices_selection_changed,
  });
  menu_layer_set_normal_colors(s_choice_menu, GColorWhite, GColorBlack);
  menu_layer_set_highlight_colors(s_choice_menu, list_highlight(), list_highlight_text());
  layer_add_child(root, menu_layer_get_layer(s_choice_menu));

  s_detail_open = true;
  s_choice_count = 0;
  s_question_expected = 0;
#ifndef PBL_PLATFORM_APLITE
  s_question_description_len = 0;
  s_question_description[0] = '\0';
  s_question_description_expected = 0;
  s_question_description_next = 0;
  s_answer_detail_choice = -1;
  s_choice_description[0] = '\0';
  s_choice_full_label[0] = '\0';
  s_choice_description_loading = false;
  s_marquee_text_version = 0;
  oc_marquee_metrics_clear(&s_marquee_metrics);
#endif
  s_answer_pending = false;
  s_send_pending = false;
  s_prompt_uploading = false;
  s_reply_len = 0;
  s_reply_next = 0;
  s_reply_expected = 0;
  s_detail_message_id[0] = '\0';
  s_permission_request_id[0] = '\0';
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  layout_detail_header();
  show_reply_text("Fetching session...");
  detail_show_reply_mode();
}

static void detail_window_unload(Window *window) {
  s_detail_open = false;
  s_detail_subagent_count = 0;
  s_send_pending = false;
  s_prompt_uploading = false;
#ifndef PBL_PLATFORM_APLITE
  question_marquee_stop();
#endif
#ifndef PBL_PLATFORM_APLITE
  if (s_dictation) dictation_session_stop(s_dictation);
#endif
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) == APP_MSG_OK) {
    dict_write_uint8(out, MESSAGE_KEY_detail_close, 1);
    dict_write_cstring(out, MESSAGE_KEY_session_id, s_detail_session);
    app_message_outbox_send();
  }
  cancel_result_timer();
  text_layer_destroy(s_detail_header);
  s_detail_header = NULL;
  layer_destroy(s_detail_status_layer);
  s_detail_status_layer = NULL;
  layer_destroy(s_header_bg);
  s_header_bg = NULL;
  layer_destroy(s_header_rule);
  s_header_rule = NULL;
  scroll_layer_destroy(s_detail_scroll);
  s_detail_scroll = NULL;
  text_layer_destroy(s_detail_text);
  s_detail_text = NULL;
#ifndef PBL_PLATFORM_APLITE
  if (s_answer_label_text) {
    text_layer_destroy(s_answer_label_text);
    s_answer_label_text = NULL;
  }
  if (s_answer_description_text) {
    text_layer_destroy(s_answer_description_text);
    s_answer_description_text = NULL;
  }
#endif
  text_layer_destroy(s_question_prompt);
  s_question_prompt = NULL;
  menu_layer_destroy(s_choice_menu);
  s_choice_menu = NULL;
}

static void request_detail(const char *session_id, const char *name, uint8_t flags,
                           uint8_t subagent_count) {
  copy_clean(s_detail_session, sizeof(s_detail_session), session_id, true);
  copy_clean(s_detail_name, sizeof(s_detail_name), name ? name : "Session", true);
  s_detail_flags = flags;
  s_detail_subagent_count = subagent_count;
  s_reply_len = 0;
  s_reply_next = 0;
  s_reply_expected = 0;
  s_choice_count = 0;
  s_question_expected = 0;
#ifndef PBL_PLATFORM_APLITE
  s_question_description_len = 0;
  s_question_description[0] = '\0';
  s_question_description_expected = 0;
  s_question_description_next = 0;
  s_answer_detail_choice = -1;
  s_choice_description[0] = '\0';
  s_choice_full_label[0] = '\0';
  s_choice_description_loading = false;
  question_marquee_stop();
#endif
  s_answer_pending = false;
  s_send_pending = false;
  s_prompt_uploading = false;
  s_detail_message_id[0] = '\0';
  s_permission_request_id[0] = '\0';

  if (window_stack_get_top_window() != s_detail_window) {
    window_stack_push(s_detail_window, true);
  } else if (s_detail_header) {
    set_detail_header(s_detail_name, "");
    show_reply_text("Fetching session...");
    detail_show_reply_mode();
    layout_detail_header();
  }
  spinner_sync();

  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) == APP_MSG_OK) {
    dict_write_uint8(out, MESSAGE_KEY_detail_req, 1);
    dict_write_cstring(out, MESSAGE_KEY_session_id, s_detail_session);
    write_protocol_capabilities(out);
    app_message_outbox_send();
  }
}

// ---------------------------------------------------------------- incoming messages

#ifndef PBL_PLATFORM_APLITE
static size_t prompt_chunk_len(size_t offset) {
  if (offset >= s_prompt_len) return 0;
  size_t len = s_prompt_len - offset;
  if (len > PROMPT_CHUNK_BYTES) len = PROMPT_CHUNK_BYTES;
  while (len > 0 && offset + len < s_prompt_len &&
         ((unsigned char)s_prompt_text[offset + len] & 0xc0) == 0x80) {
    len--;
  }
  if (len == 0) len = 1;
  return len;
}

static int count_prompt_chunks(void) {
  int count = 0;
  size_t offset = 0;
  while (offset < s_prompt_len) {
    offset += prompt_chunk_len(offset);
    count++;
  }
  return count;
}

static void prompt_fail(const char *text) {
  s_prompt_uploading = false;
  s_send_pending = false;
  detail_error(text);
}

static void send_next_prompt_message(void) {
  if (!s_prompt_uploading) return;
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) {
    prompt_fail("Could not send the reply.");
    return;
  }

  if (s_prompt_phase == 0) {
    dict_write_uint8(out, MESSAGE_KEY_send_prompt_begin, 1);
    dict_write_cstring(out, MESSAGE_KEY_session_id, s_detail_session);
    dict_write_uint8(out, MESSAGE_KEY_send_delivery, s_prompt_delivery);
    dict_write_uint8(out, MESSAGE_KEY_send_prompt_count, (uint8_t)s_prompt_chunks);
    s_prompt_phase = 1;
  } else if (s_prompt_next < s_prompt_chunks) {
    size_t len = prompt_chunk_len(s_prompt_offset);
    char chunk[PROMPT_CHUNK_BYTES + 1];
    memcpy(chunk, s_prompt_text + s_prompt_offset, len);
    chunk[len] = '\0';
    dict_write_uint8(out, MESSAGE_KEY_send_prompt_index, (uint8_t)s_prompt_next);
    dict_write_cstring(out, MESSAGE_KEY_send_prompt_chunk, chunk);
    s_prompt_next++;
    s_prompt_offset += len;
  } else if (s_prompt_phase == 1) {
    dict_write_uint8(out, MESSAGE_KEY_send_prompt_end, 1);
    s_prompt_phase = 2;
  } else {
    s_prompt_uploading = false;
    return;
  }

  send_action();
}

static void start_prompt_upload(void) {
  if (!s_prompt_len) {
    prompt_fail("Reply is empty.");
    return;
  }
  s_prompt_chunks = count_prompt_chunks();
  if (s_prompt_chunks < 1 || s_prompt_chunks > 255) {
    prompt_fail("Reply is too long to send.");
    return;
  }
  s_prompt_offset = 0;
  s_prompt_next = 0;
  s_prompt_phase = 0;
  s_prompt_uploading = true;
  s_send_pending = true;
  detail_show_reply_mode();
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  show_reply_text("Sending reply...");
  send_next_prompt_message();
}

static void outbox_sent(DictionaryIterator *iter, void *context) {
  if (!s_prompt_uploading) return;
  if (s_prompt_phase == 2) {
    s_prompt_phase = 3;
    s_prompt_uploading = false;
    return;
  }
  send_next_prompt_message();
}

static const char *dictation_error_text(DictationSessionStatus status) {
  switch (status) {
    case DictationSessionStatusFailureTranscriptionRejected: return "Reply canceled.";
    case DictationSessionStatusFailureTranscriptionRejectedWithError: return "Dictation was rejected.";
    case DictationSessionStatusFailureSystemAborted: return "Dictation was interrupted.";
    case DictationSessionStatusFailureNoSpeechDetected: return "No speech detected.";
    case DictationSessionStatusFailureConnectivityError: return "Phone connection lost during dictation.";
    case DictationSessionStatusFailureDisabled: return "Dictation is disabled in the Pebble app.";
    case DictationSessionStatusFailureInternalError: return "Dictation failed.";
    case DictationSessionStatusFailureRecognizerError: return "Speech recognition failed.";
    default: return "Dictation failed.";
  }
}

static void dictation_callback(DictationSession *session, DictationSessionStatus status,
                              char *transcription, void *context) {
  if (!s_detail_open) return;
  if (status != DictationSessionStatusSuccess) {
    detail_error(dictation_error_text(status));
    return;
  }
  copy_clean(s_prompt_text, sizeof(s_prompt_text), transcription, false);
  s_prompt_len = strlen(s_prompt_text);
  if (!s_prompt_len) {
    detail_error("No speech detected.");
    return;
  }
  if (s_detail_flags & FLAG_RUNNING) {
    detail_show_send_mode();
  } else {
    s_prompt_delivery = 0;
    start_prompt_upload();
  }
}

static void handle_send_result(DictionaryIterator *iter) {
  if (!s_detail_open || !s_send_pending || !detail_matches(iter)) return;
  cancel_result_timer();
  int ok = tuple_int(iter, MESSAGE_KEY_send_ok, 0);
  const char *text = tuple_string(iter, MESSAGE_KEY_send_result_text,
                                  ok ? "Reply sent." : "Could not send the reply.");
  s_send_pending = false;
  s_prompt_uploading = false;
  detail_show_reply_mode();
  set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
  show_incoming_text(text);
}
#endif

static void outbox_failed(DictionaryIterator *iter, AppMessageResult reason, void *context) {
  if (!s_detail_open || (!s_answer_pending && !s_prompt_uploading)) return;
  if (s_prompt_uploading || tuple_present(iter, MESSAGE_KEY_answer_req) ||
      tuple_present(iter, MESSAGE_KEY_permission_decision)) {
    cancel_result_timer();
    action_timeout(NULL);
  }
}

static __attribute__((noinline)) void append_reply_chunk(const char *chunk) {
  if (!chunk || !chunk[0]) return;
  size_t len = strlen(chunk);
  if (s_reply_len + len + 1 >= sizeof(s_reply_buffer)) {
    len = sizeof(s_reply_buffer) - s_reply_len - 1;
    // Do not leave a half-written UTF-8 sequence at the end of the buffer.
    while (len > 0 && ((unsigned char)chunk[len] & 0xc0) == 0x80) len--;
    if (len > 0 && ((unsigned char)chunk[len - 1] & 0xc0) == 0xc0) len--;
  }
  memcpy(s_reply_buffer + s_reply_len, chunk, len);
  s_reply_len += len;
  s_reply_buffer[s_reply_len] = '\0';
}

#ifndef PBL_PLATFORM_APLITE
static void append_question_description(const char *chunk) {
  if (!chunk || !chunk[0]) return;
  size_t len = strlen(chunk);
  size_t used = (size_t)s_question_description_len;
  if (used + len + 1 >= sizeof(s_question_description)) {
    len = sizeof(s_question_description) - used - 1;
    while (len > 0 && ((unsigned char)chunk[len] & 0xc0) == 0x80) len--;
    if (len > 0 && ((unsigned char)chunk[len - 1] & 0xc0) == 0xc0) len--;
  }
  memcpy(s_question_description + used, chunk, len);
  s_question_description_len += (int)len;
  s_question_description[s_question_description_len] = '\0';
}
#endif

static void handle_list_begin(DictionaryIterator *iter) {
  s_incoming_count = 0;
  oc_legacy_list_begin(&s_legacy_list, tuple_int(iter, MESSAGE_KEY_count, -1));
#ifndef PBL_PLATFORM_APLITE
  oc_list_protocol_reset(&s_list_v2);
#endif
  // Keep the current rows visible while the replacement list arrives. Clearing here caused the
  // "Connecting..." flash on every update.
  if (!s_have_list) {
    s_list_loading = true;
    if (s_list_menu) menu_layer_reload_data(s_list_menu);
  }
}

static __attribute__((noinline)) void handle_list_session(DictionaryIterator *iter) {
  int index = tuple_int(iter, MESSAGE_KEY_index, -1);
  int row = oc_legacy_list_row(&s_legacy_list, index);
  if (row == OC_LEGACY_ROW_INVALID) {
    oc_legacy_list_reset(&s_legacy_list);
    s_incoming_count = 0;
    return;
  }
  // Keep the first frame for each index. A delayed duplicate cannot overwrite a newer row or
  // stand in for a missing one; the coverage mask still requires every declared index.
  if (row == OC_LEGACY_ROW_DUPLICATE) return;
  const char *id = tuple_string(iter, MESSAGE_KEY_session_id, "");
  if (!id[0]) {
    // A blank row would look like a real session after commit. Invalidate this list and keep
    // the previous complete rows visible.
    oc_legacy_list_reset(&s_legacy_list);
    s_incoming_count = 0;
    return;
  }
  Session *session = &s_incoming[index];
  copy_clean(session->id, sizeof(session->id), id, true);
  copy_clean(session->name, sizeof(session->name),
             tuple_string(iter, MESSAGE_KEY_session_name, "Untitled"), true);
  session->flags = (uint8_t)tuple_int(iter, MESSAGE_KEY_session_flags, 0);
  // Missing count on a reused incoming slot intentionally clears its stale value.
  session->subagent_count = oc_subagent_count_value(
      tuple_int(iter, MESSAGE_KEY_subagent_count, 0));
  if (index + 1 > s_incoming_count) s_incoming_count = index + 1;
}

#ifndef PBL_PLATFORM_APLITE
static bool parse_list_rows(const char *data, int length, int *row_count) {
  const char *p = data;
  const char *end = data + length;
  while (p < end) {
    OcListRowView row;
    if (!oc_list_decode_row(p, (size_t)(end - p), &row) ||
        row.name_len > (SESSION_NAME_LEN - 1) * 4 ||
        *row_count >= MAX_SESSIONS) return false;
    Session *session = &s_incoming[*row_count];
    copy_clean_n(session->id, sizeof(session->id), row.id, row.id_len, true);
    copy_clean_n(session->name, sizeof(session->name), row.name, row.name_len, true);
    session->flags = row.flags;
    session->subagent_count = row.subagents;
    p += row.consumed;
    (*row_count)++;
  }
  return p == end;
}
#endif

static void commit_incoming_list(const char *status) {
  memcpy(s_sessions, s_incoming, sizeof(s_sessions));
  s_session_count = s_incoming_count;
  if (s_session_count > MAX_SESSIONS) s_session_count = MAX_SESSIONS;
  s_list_loading = false;
  s_have_list = true;
  if (s_connect_timer) {
    app_timer_cancel(s_connect_timer);
    s_connect_timer = NULL;
  }
  if (status) {
    copy_clean(s_status_text, sizeof(s_status_text), status, true);
  } else {
    snprintf(s_status_text, sizeof(s_status_text), "%d session%s", s_session_count,
             s_session_count == 1 ? "" : "s");
  }
  bool detail_found = false;
  for (int i = 0; i < s_session_count; i++) {
    if (s_detail_session[0] && strcmp(s_sessions[i].id, s_detail_session) == 0) {
      s_detail_flags = s_sessions[i].flags;
      s_detail_subagent_count = s_detail_open ? s_sessions[i].subagent_count : 0;
      detail_found = true;
      break;
    }
  }
  if (!detail_found) {
    s_detail_flags = 0;
    s_detail_subagent_count = 0;
  }
  if (s_detail_open) layout_detail_header();
  list_recalc_spinner();
  if (s_list_menu) menu_layer_reload_data(s_list_menu);
  if (s_footer_layer) layer_mark_dirty(s_footer_layer);
}

#ifndef PBL_PLATFORM_APLITE
static void handle_list_v2(DictionaryIterator *iter) {
  oc_legacy_list_reset(&s_legacy_list);
  int snapshot, sequence, frames, expected;
  if (!tuple_packed_int(iter, MESSAGE_KEY_list_snapshot, &snapshot) || snapshot <= 0 ||
      !tuple_packed_int(iter, MESSAGE_KEY_list_sequence, &sequence) ||
      !tuple_packed_int(iter, MESSAGE_KEY_list_frames, &frames) ||
      !tuple_packed_int(iter, MESSAGE_KEY_list_count, &expected)) {
    oc_list_protocol_reset(&s_list_v2);
    s_incoming_count = 0;
    return;
  }
  Tuple *rows = dict_find(iter, MESSAGE_KEY_list_rows);
  if (!rows || rows->type != TUPLE_CSTRING || rows->length < 1) {
    oc_list_protocol_reset(&s_list_v2);
    s_incoming_count = 0;
    return;
  }
  size_t tuple_len = (size_t)rows->length;
  const char *row_data = rows->value->cstring;
  size_t rows_len;
  if (!oc_list_tuple_payload(row_data, tuple_len, &rows_len)) {
    oc_list_protocol_reset(&s_list_v2);
    s_incoming_count = 0;
    return;
  }
  if (!oc_list_protocol_begin(&s_list_v2, (uint32_t)snapshot,
                              sequence, frames, expected)) {
    s_incoming_count = 0;
    return;
  }
  if (sequence == 0) {
    s_incoming_count = 0;
  }
  if (!parse_list_rows(row_data, (int)rows_len, &s_incoming_count)) {
    oc_list_protocol_reset(&s_list_v2);
    s_incoming_count = 0;
    return;
  }
  if (!oc_list_protocol_finish(&s_list_v2)) return;
  if (s_incoming_count != s_list_v2.expected) {
    oc_list_protocol_reset(&s_list_v2);
    s_incoming_count = 0;
    return;
  }
  Tuple *status = dict_find(iter, MESSAGE_KEY_status_text);
  const char *footer = NULL;
  if (status) {
    size_t footer_length;
    if (status->type != TUPLE_CSTRING ||
        !oc_list_tuple_payload(status->value->cstring, status->length, &footer_length)) {
      oc_list_protocol_reset(&s_list_v2);
      s_incoming_count = 0;
      return;
    }
    footer = status->value->cstring;
  }
  // Commit only after every sequence and row has validated.
  commit_incoming_list(footer);
}
#endif

static bool list_has_visible_spinner(void) {
  if (!s_list_menu || s_session_count <= 0) return false;
  ScrollLayer *scroll = menu_layer_get_scroll_layer(s_list_menu);
  if (!scroll) return false;
  GRect bounds = layer_get_bounds(menu_layer_get_layer(s_list_menu));
  int scroll_y = scroll_layer_get_content_offset(scroll).y;
  OcRowRange range;
  if (!oc_visible_row_range(s_session_count, LIST_ROW_HEIGHT, bounds.size.h, scroll_y, &range)) {
    return false;
  }
  for (int i = range.first; i <= range.last; i++) {
    if (session_shows_spinner(s_sessions[i].flags)) return true;
  }
  return false;
}

static OcSurface spinner_surface(void) {
  Window *top = window_stack_get_top_window();
  if (top == s_list_window && s_list_visible) return OC_SURFACE_LIST;
  if (top == s_detail_window && s_detail_visible) return OC_SURFACE_DETAIL;
  return OC_SURFACE_NONE;
}

static OcSpinnerState spinner_state_now(void) {
  OcSpinnerState state = {
    .app_focused = s_app_focused,
    .surface = spinner_surface(),
    .list_visible_spinner = false,
    .detail_spinner = false,
  };
  if (state.surface == OC_SURFACE_LIST) {
    state.list_visible_spinner = list_has_visible_spinner();
  } else if (state.surface == OC_SURFACE_DETAIL) {
    state.detail_spinner = detail_spinner_active();
  }
  return state;
}

static bool spinner_should_run_now(void) {
  OcSpinnerState state = spinner_state_now();
  return oc_spinner_should_run(&state);
}

static void spinner_ensure(void) {
  if (s_spin_timer || !spinner_should_run_now()) return;
  s_spin_timer = app_timer_register(SPINNER_INTERVAL_MS, spinner_tick, NULL);
}

static void spinner_sync(void) {
  OcSpinnerState state = spinner_state_now();
  OcTimerAction action = oc_spinner_timer_action(&state, s_spin_timer != NULL);
  if (action == OC_TIMER_START) {
    spinner_ensure();
  } else if (action == OC_TIMER_CANCEL) {
    app_timer_cancel(s_spin_timer);
    s_spin_timer = NULL;
  }
}

static void list_recalc_spinner(void) {
  spinner_sync();
}

static void app_focus_changed(bool in_focus) {
  s_app_focused = in_focus;
  spinner_sync();
#ifndef PBL_PLATFORM_APLITE
  question_marquee_sync(false);
#endif
}

static void app_focus_will_change(bool in_focus) {
  if (!in_focus) app_focus_changed(false);
}

static void app_focus_did_change(bool in_focus) {
  app_focus_changed(in_focus);
}

static __attribute__((noinline)) void handle_list_end(DictionaryIterator *iter) {
  if (!oc_legacy_list_complete(&s_legacy_list)) {
    // A dropped, stale, or out-of-range legacy row never replaces the visible list.
    oc_legacy_list_reset(&s_legacy_list);
    s_incoming_count = 0;
    return;
  }
  s_incoming_count = s_legacy_list.expected;
  oc_legacy_list_reset(&s_legacy_list);
  commit_incoming_list(tuple_string(iter, MESSAGE_KEY_status_text, NULL));
}

static void open_reply_clear(void) {
  s_open_reply_pending = false;
  s_open_reply_token = 0;
  s_open_reply_attempts = 0;
  if (s_open_reply_timer) {
    app_timer_cancel(s_open_reply_timer);
    s_open_reply_timer = NULL;
  }
}

static void open_reply_clear_notice(void) {
  s_open_reply_notice = false;
  s_open_reply_notice_text[0] = '\0';
  if (s_footer_layer) layer_mark_dirty(s_footer_layer);
}

static void open_reply_show_notice(const char *text) {
  if (s_detail_open || !s_list_window ||
      window_stack_get_top_window() != s_list_window) return;
  copy_clean(s_open_reply_notice_text, sizeof(s_open_reply_notice_text),
             text && text[0] ? text : "Open link unavailable", true);
  s_open_reply_notice = true;
  if (s_footer_layer) layer_mark_dirty(s_footer_layer);
}

static void open_reply_send_request(void) {
  if (!s_open_reply_pending) return;
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) == APP_MSG_OK) {
    dict_write_int32(out, MESSAGE_KEY_open_reply, (int32_t)s_open_reply_token);
    app_message_outbox_send();
  }
}

static void open_reply_timeout(void *data) {
  s_open_reply_timer = NULL;
  if (!s_open_reply_pending) return;
  if (oc_open_reply_retries_exhausted(s_open_reply_attempts)) {
    open_reply_clear();
    open_reply_show_notice("Open link timed out");
    return;
  }
  s_open_reply_attempts++;
  open_reply_send_request();
  s_open_reply_timer = app_timer_register(OPEN_REPLY_RETRY_MS, open_reply_timeout, NULL);
}

static void open_reply_start(void) {
  if (launch_reason() != APP_LAUNCH_TIMELINE_ACTION) return;
  uint32_t token = launch_get_args();
  // openWatchApp passes a positive signed 31-bit value. Zero and the sign bit mean no route.
  if (token == 0 || token > OPEN_REPLY_TOKEN_MAX) {
    open_reply_show_notice("Open link unavailable");
    return;
  }
  s_open_reply_pending = true;
  s_open_reply_token = token;
  s_open_reply_attempts = 0;
  s_open_reply_timer = app_timer_register(OPEN_REPLY_RETRY_MS, open_reply_timeout, NULL);
}

static void request_detail_for_session(const char *session_id) {
  const char *name = "Session";
  uint8_t flags = 0;
  uint8_t subagent_count = 0;
  for (int i = 0; i < s_session_count; i++) {
    if (strcmp(s_sessions[i].id, session_id) == 0) {
      name = s_sessions[i].name;
      flags = s_sessions[i].flags;
      subagent_count = s_sessions[i].subagent_count;
      break;
    }
  }
  request_detail(session_id, name, flags, subagent_count);
}

static void handle_open_reply_response(DictionaryIterator *iter) {
  if (!s_open_reply_pending) return;
  int32_t token = (int32_t)tuple_int(iter, MESSAGE_KEY_open_reply, 0);
  if (token <= 0 || (uint32_t)token != s_open_reply_token) return;
  const char *session_id = tuple_string(iter, MESSAGE_KEY_session_id, "");
  bool route = session_id && session_id[0] && !s_detail_open &&
               window_stack_get_top_window() == s_list_window;
  const char *status = tuple_string(iter, MESSAGE_KEY_status_text, "Open link unavailable");
  // A response only answers this launch once. Never replace a detail the user already opened.
  open_reply_clear();
  if (route) {
    open_reply_clear_notice();
    request_detail_for_session(session_id);
  } else if (!session_id || !session_id[0]) {
    open_reply_show_notice(status);
  }
}

static void spinner_tick(void *data) {
  s_spin_timer = NULL;
  if (!spinner_should_run_now()) return;
  s_spin_frame = (s_spin_frame + 1) % (int)ARRAY_LENGTH(SPINNER_GLYPHS);
  OcSurface surface = spinner_surface();
  if (surface == OC_SURFACE_LIST && s_list_menu) {
    layer_mark_dirty(menu_layer_get_layer(s_list_menu));
  } else if (surface == OC_SURFACE_DETAIL && s_detail_status_layer) {
    layer_mark_dirty(s_detail_status_layer);
  }
  s_spin_timer = app_timer_register(SPINNER_INTERVAL_MS, spinner_tick, NULL);
}

static __attribute__((noinline)) void handle_detail(DictionaryIterator *iter) {
  if (!s_detail_open || !detail_matches(iter)) return;
  int kind = tuple_int(iter, MESSAGE_KEY_detail_kind, 0);
  const char *title = tuple_string(iter, MESSAGE_KEY_detail_title, "Session");
  // Any new detail envelope replaces an unfinished reply transfer. Late chunks or a stale end
  // from the old transfer must not display text or mark the wrong message read.
  s_reply_expected = 0;

  if (kind == DETAIL_QUESTION) {
    text_layer_set_text(s_detail_text, "");
    await_result();
    if (!s_result_timer) return;
    // Reply and question transfers are mutually exclusive. Keep choices hidden until commit.
    s_reply_next = 0;
    s_detail_message_id[0] = '\0';
    s_permission_request_id[0] = '\0';
    copy_clean(s_question_title, sizeof(s_question_title),
               tuple_string(iter, MESSAGE_KEY_question_title, title), true);
    copy_clean(s_question_field, sizeof(s_question_field),
               tuple_string(iter, MESSAGE_KEY_question_field, "Choose"), true);
    copy_clean(s_question_notice, sizeof(s_question_notice),
               tuple_string(iter, MESSAGE_KEY_question_notice, ""), true);
    s_question_multi = tuple_int(iter, MESSAGE_KEY_question_multi, 0) != 0;
    s_question_expected = tuple_int(iter, MESSAGE_KEY_question_count, 0);
#ifndef PBL_PLATFORM_APLITE
    s_question_description_len = 0;
    s_question_description[0] = '\0';
    s_question_description_expected = tuple_int(iter, MESSAGE_KEY_question_description_count, 0);
    s_question_description_next = 0;
      s_answer_detail_choice = -1;
    s_choice_description[0] = '\0';
    s_choice_full_label[0] = '\0';
    s_choice_description_loading = false;
#endif
    s_choice_count = 0;
    s_answer_pending = false;
    for (int i = 0; i < MAX_CHOICES; i++) {
      s_choices[i].label[0] = '\0';
      s_choices[i].selected = false;
      s_choices[i].done = false;
    }
    if (s_question_notice[0]) {
      snprintf(s_question_prompt_text, sizeof(s_question_prompt_text),
               "%.60s - %.35s - %.24s", s_question_title, s_question_field, s_question_notice);
    } else {
      snprintf(s_question_prompt_text, sizeof(s_question_prompt_text),
               "%.60s - %.40s", s_question_title, s_question_field);
    }
    text_layer_set_text(s_question_prompt, s_question_prompt_text);
    set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
    detail_show_question_mode();
    if (s_choice_menu) menu_layer_reload_data(s_choice_menu);
    return;
  }

  if (kind == DETAIL_MESSAGE) {
    if (!s_send_pending) {
      cancel_result_timer();
      s_answer_pending = false;
    }
    s_detail_message_id[0] = '\0';
    s_permission_request_id[0] = '\0';
    const char *text = tuple_string(iter, MESSAGE_KEY_detail_text,
                                    "No latest reply is available for this session.");
    set_detail_header(title, "");
    detail_show_reply_mode();
    show_incoming_text(text);
    return;
  }

  if (kind == DETAIL_PERMISSION) {
    s_detail_message_id[0] = '\0';
    copy_clean(s_permission_request_id, sizeof(s_permission_request_id),
               tuple_string(iter, MESSAGE_KEY_permission_request_id, ""), true);
    const char *text = tuple_string(iter, MESSAGE_KEY_detail_text,
                                    "Permission request details unavailable.");
    set_detail_header(title, "");
    detail_show_permission_mode();
    show_incoming_text(text);
    return;
  }

  if (kind == DETAIL_REPLY) {
    s_permission_request_id[0] = '\0';
    copy_clean(s_detail_message_id, sizeof(s_detail_message_id),
               tuple_string(iter, MESSAGE_KEY_detail_message_id, ""), true);
    s_reply_len = 0;
    s_reply_next = 0;
    s_reply_expected = tuple_int(iter, MESSAGE_KEY_reply_count, 0);
    s_reply_buffer[0] = '\0';
    set_detail_header(title, "");
    detail_show_reply_mode();
    show_reply_text("Loading reply...");
    return;
  }
}

static __attribute__((noinline)) void handle_reply_chunk(DictionaryIterator *iter) {
  if (!s_detail_open || s_detail_mode != DETAIL_REPLY || !detail_matches(iter)) return;
  int index = tuple_int(iter, MESSAGE_KEY_reply_index, -1);
  const char *chunk = tuple_string(iter, MESSAGE_KEY_reply_chunk, NULL);
  if (!chunk || !oc_reply_chunk_accepts(s_reply_expected, s_reply_next, index)) return;
  append_reply_chunk(chunk);
  s_reply_next++;
}

static void request_mark_read(void) {
  if (!s_detail_message_id[0]) return;
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) != APP_MSG_OK) return;
  dict_write_uint8(out, MESSAGE_KEY_mark_read, 1);
  dict_write_cstring(out, MESSAGE_KEY_session_id, s_detail_session);
  dict_write_cstring(out, MESSAGE_KEY_detail_message_id, s_detail_message_id);
  app_message_outbox_send();
}

static __attribute__((noinline)) void handle_reply_end(DictionaryIterator *iter) {
  if (!s_detail_open || s_detail_mode != DETAIL_REPLY || !detail_matches(iter) ||
      s_reply_expected <= 0) return;
  // AppMessage can drop an individual chunk while later frames still arrive. Never show a
  // partial reply and never mark the message read unless the declared transfer is complete.
  if (!oc_reply_transfer_complete(s_reply_expected, s_reply_next)) {
    s_reply_expected = 0;
    s_reply_next = 0;
    s_reply_buffer[0] = '\0';
    detail_error("Reply incomplete");
    return;
  }
  s_reply_expected = 0;
  s_reply_next = 0;
  show_reply_text(s_reply_buffer);
  request_mark_read();
}

#ifndef PBL_PLATFORM_APLITE
static void handle_question_description(DictionaryIterator *iter) {
  if (!s_detail_open || s_detail_mode != DETAIL_QUESTION || !detail_matches(iter)) return;
  int index = tuple_int(iter, MESSAGE_KEY_question_description_index, -1);
  const char *chunk = tuple_string(iter, MESSAGE_KEY_question_description_chunk, NULL);
  if (index != s_question_description_next || !chunk ||
      strlen(chunk) + s_question_description_len >= sizeof(s_question_description)) {
    detail_error("Question incomplete.");
    return;
  }
  append_question_description(chunk);
  s_question_description_next++;
  question_marquee_text_changed();
  if (s_choice_menu) menu_layer_reload_data(s_choice_menu);
}

static void handle_choice_detail(DictionaryIterator *iter) {
  if (!s_detail_open || s_detail_mode != DETAIL_ANSWER_TEXT || !detail_matches(iter)) return;
  if (s_answer_detail_choice < 0) return;
  int index = tuple_int(iter, MESSAGE_KEY_choice_index, s_answer_detail_choice);
  if (index != s_answer_detail_choice) return;
  copy_clean(s_choice_full_label, sizeof(s_choice_full_label),
             tuple_string(iter, MESSAGE_KEY_choice_label, s_choices[index].label), true);
  copy_clean(s_choice_description, sizeof(s_choice_description),
             tuple_string(iter, MESSAGE_KEY_choice_description, ""), true);
  s_choice_description_loading = false;
  layout_answer_detail(false);
}
#endif

static void handle_choice(DictionaryIterator *iter) {
  if (!s_detail_open || s_detail_mode != DETAIL_QUESTION || !detail_matches(iter)) return;
  int index = tuple_int(iter, MESSAGE_KEY_choice_index, -1);
  if (index >= MAX_CHOICES || !oc_reply_chunk_accepts(s_question_expected, s_reply_next, index)) {
    detail_error("Question incomplete.");
    return;
  }
  copy_clean(s_choices[index].label, sizeof(s_choices[index].label),
             tuple_string(iter, MESSAGE_KEY_choice_label, ""), true);
  int flags = tuple_int(iter, MESSAGE_KEY_choice_flags, 0);
  s_choices[index].selected = (flags & 1) != 0;
  s_choices[index].done = (flags & 2) != 0;
  s_reply_next++;
}

static void handle_question_end(DictionaryIterator *iter) {
  if (!s_detail_open || s_detail_mode != DETAIL_QUESTION || !detail_matches(iter)) return;
  if (!s_question_expected && s_choice_count) return;
  int expected = tuple_int(iter, MESSAGE_KEY_question_count, s_question_expected);
  int descriptions = 0, chunks = 0;
#ifndef PBL_PLATFORM_APLITE
  descriptions = s_question_description_expected;
  chunks = s_question_description_next;
#endif
  if (!oc_question_complete(s_question_expected, s_reply_next, expected, descriptions, chunks)) {
    detail_error("Question incomplete.");
    return;
  }
  cancel_result_timer();
  s_question_expected = 0;
  s_choice_count = expected;
  s_answer_pending = false;
  if (s_choice_menu) menu_layer_reload_data(s_choice_menu);
#ifndef PBL_PLATFORM_APLITE
  question_marquee_start();
#endif
}

static __attribute__((noinline)) void handle_result(DictionaryIterator *iter) {
  int ok = tuple_int(iter, MESSAGE_KEY_result_ok, 0);
  const char *text = tuple_string(iter, MESSAGE_KEY_result_text, "");
  if (!s_detail_open || !s_answer_pending || !s_detail_header || !detail_matches(iter)) return;
  cancel_result_timer();
  s_answer_pending = false;

  if (ok) {
    detail_show_reply_mode();
    set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
    show_incoming_text(text && text[0] ? text : "OpenCode accepted the answer.");
    vibes_short_pulse();
    s_result_timer = app_timer_register(1100, result_pop, NULL);
  } else {
    detail_show_reply_mode();
    set_detail_header(s_detail_name[0] ? s_detail_name : "Session", "");
    show_incoming_text(text && text[0] ? text : "Could not answer the question.");
  }
}

static void handle_clear_result(DictionaryIterator *iter) {
  int ok = tuple_int(iter, MESSAGE_KEY_clear_ok, 0);
  const char *text = tuple_string(iter, MESSAGE_KEY_clear_text,
                                  ok ? "Cleared" : "Could not clear status.");
  copy_clean(s_status_text, sizeof(s_status_text), text, true);
  if (s_footer_layer) layer_mark_dirty(s_footer_layer);
}

#ifndef PBL_PLATFORM_APLITE
static void handle_canned_begin(DictionaryIterator *iter) {
  s_canned_count = 0;
  s_canned_loading = true;
  if (s_canned_menu) menu_layer_reload_data(s_canned_menu);
  if (s_canned_footer) layer_mark_dirty(s_canned_footer);
}

static void handle_canned_reply(DictionaryIterator *iter) {
  int index = tuple_int(iter, MESSAGE_KEY_canned_index, -1);
  if (index < 0 || index >= MAX_CANNED_REPLIES) return;
  copy_clean(s_canned_replies[index], sizeof(s_canned_replies[index]),
             tuple_string(iter, MESSAGE_KEY_canned_text, ""), true);
  if (index + 1 > s_canned_count) s_canned_count = index + 1;
}

static void handle_canned_end(DictionaryIterator *iter) {
  int count = tuple_int(iter, MESSAGE_KEY_canned_count, s_canned_count);
  if (count < 0) count = 0;
  if (count > MAX_CANNED_REPLIES) count = MAX_CANNED_REPLIES;
  s_canned_count = count;
  s_canned_loading = false;
  if (s_canned_timer) {
    app_timer_cancel(s_canned_timer);
    s_canned_timer = NULL;
  }
  if (s_canned_menu) menu_layer_reload_data(s_canned_menu);
  if (s_canned_footer) layer_mark_dirty(s_canned_footer);
}
#endif

static void inbox_received(DictionaryIterator *iter, void *context) {
  if (tuple_present(iter, MESSAGE_KEY_open_reply)) {
    handle_open_reply_response(iter);
    return;
  }
#ifndef PBL_PLATFORM_APLITE
  if (tuple_int(iter, MESSAGE_KEY_canned_begin, 0)) {
    handle_canned_begin(iter);
    return;
  }
  if (tuple_present(iter, MESSAGE_KEY_canned_text)) {
    handle_canned_reply(iter);
    return;
  }
  if (tuple_int(iter, MESSAGE_KEY_canned_end, 0)) {
    handle_canned_end(iter);
    return;
  }
#endif
  if (tuple_int(iter, MESSAGE_KEY_list_begin, 0)) {
    handle_list_begin(iter);
    return;
  }
#ifndef PBL_PLATFORM_APLITE
  if (tuple_present(iter, MESSAGE_KEY_list_snapshot)) {
    handle_list_v2(iter);
    return;
  }
#endif
  if (tuple_int(iter, MESSAGE_KEY_list_end, 0)) {
    handle_list_end(iter);
    return;
  }
  if (tuple_present(iter, MESSAGE_KEY_index) && tuple_present(iter, MESSAGE_KEY_session_id)) {
    handle_list_session(iter);
    return;
  }
  if (tuple_present(iter, MESSAGE_KEY_detail_kind)) {
    handle_detail(iter);
    return;
  }
  if (tuple_present(iter, MESSAGE_KEY_reply_chunk)) {
    handle_reply_chunk(iter);
    return;
  }
  if (tuple_int(iter, MESSAGE_KEY_reply_end, 0)) {
    handle_reply_end(iter);
    return;
  }
#ifndef PBL_PLATFORM_APLITE
  if (tuple_present(iter, MESSAGE_KEY_question_description_chunk)) {
    handle_question_description(iter);
    return;
  }
  if (tuple_present(iter, MESSAGE_KEY_choice_detail)) {
    handle_choice_detail(iter);
    return;
  }
#endif
  if (tuple_present(iter, MESSAGE_KEY_choice_label)) {
    handle_choice(iter);
    return;
  }
  if (tuple_int(iter, MESSAGE_KEY_question_end, 0)) {
    handle_question_end(iter);
    return;
  }
  if (tuple_present(iter, MESSAGE_KEY_result_ok)) {
    handle_result(iter);
    return;
  }
#ifndef PBL_PLATFORM_APLITE
  if (tuple_present(iter, MESSAGE_KEY_send_ok)) {
    handle_send_result(iter);
    return;
  }
#endif
  if (tuple_present(iter, MESSAGE_KEY_clear_ok)) {
    handle_clear_result(iter);
    return;
  }
  if (tuple_present(iter, MESSAGE_KEY_status_text)) {
    copy_clean(s_status_text, sizeof(s_status_text),
               tuple_string(iter, MESSAGE_KEY_status_text, ""), true);
    if (s_footer_layer) layer_mark_dirty(s_footer_layer);
  }
}

static void inbox_dropped(AppMessageResult reason, void *context) {
  APP_LOG(APP_LOG_LEVEL_WARNING, "Inbox dropped: %d", (int)reason);
}

static void send_hello(void *data) {
  s_connect_timer = NULL;
  OcOpenReplyHelloAction action = oc_open_reply_hello_action(s_have_list,
                                                              s_open_reply_pending);
#ifdef PBL_PLATFORM_APLITE
  if (action == OC_OPEN_REPLY_HELLO_SKIP) return;
#endif
  DictionaryIterator *out;
  if (app_message_outbox_begin(&out) == APP_MSG_OK) {
    if (action == OC_OPEN_REPLY_HELLO_TOKEN_ONLY) {
      dict_write_int32(out, MESSAGE_KEY_open_reply, (int32_t)s_open_reply_token);
    } else {
      if (action == OC_OPEN_REPLY_HELLO_NORMAL) dict_write_uint8(out, MESSAGE_KEY_req, 2);
      if (s_open_reply_pending) {
        dict_write_int32(out, MESSAGE_KEY_open_reply, (int32_t)s_open_reply_token);
      }
#ifdef PBL_PLATFORM_APLITE
      write_protocol_capabilities(out);
#endif
    }
#ifndef PBL_PLATFORM_APLITE
    write_protocol_capabilities(out);
#endif
    app_message_outbox_send();
  }
  if (action == OC_OPEN_REPLY_HELLO_NORMAL) {
    s_connect_timer = app_timer_register(3000, send_hello, NULL);
  }
}

// ---------------------------------------------------------------- app lifecycle

static void init(void) {
  s_braille_font = fonts_load_custom_font(resource_get_handle(RESOURCE_ID_BRAILLE_FONT_20));
#ifndef PBL_PLATFORM_APLITE
  s_dictation = dictation_session_create(PROMPT_TEXT_MAX, dictation_callback, NULL);
  if (s_dictation) {
    dictation_session_enable_confirmation(s_dictation, true);
    dictation_session_enable_error_dialogs(s_dictation, false);
  }
#endif
  app_message_register_inbox_received(inbox_received);
  app_message_register_inbox_dropped(inbox_dropped);
#ifndef PBL_PLATFORM_APLITE
  app_message_register_outbox_sent(outbox_sent);
#endif
  app_message_register_outbox_failed(outbox_failed);
  app_message_open(APP_MESSAGE_INBOX_SIZE, APP_MESSAGE_OUTBOX_SIZE);
  app_focus_service_subscribe_handlers((AppFocusHandlers){
    .will_focus = app_focus_will_change,
    .did_focus = app_focus_did_change,
  });

  s_list_window = window_create();
  window_set_background_color(s_list_window, GColorWhite);
  window_set_window_handlers(s_list_window, (WindowHandlers){
    .load = list_window_load,
    .unload = list_window_unload,
    .appear = list_window_appear,
    .disappear = list_window_disappear,
  });

  s_detail_window = window_create();
  window_set_background_color(s_detail_window, GColorWhite);
  window_set_window_handlers(s_detail_window, (WindowHandlers){
    .load = detail_window_load,
    .unload = detail_window_unload,
    .appear = detail_window_appear,
    .disappear = detail_window_disappear,
  });

#ifndef PBL_PLATFORM_APLITE
  s_canned_window = window_create();
  window_set_background_color(s_canned_window, GColorWhite);
  window_set_window_handlers(s_canned_window, (WindowHandlers){
    .load = canned_window_load,
    .unload = canned_window_unload,
  });
#endif

  window_stack_push(s_list_window, false);
  open_reply_start();
  app_timer_register(300, send_hello, NULL);
}

static void deinit(void) {
  app_focus_service_unsubscribe();
  if (s_spin_timer) app_timer_cancel(s_spin_timer);
  if (s_connect_timer) app_timer_cancel(s_connect_timer);
  open_reply_clear();
  if (s_result_timer) app_timer_cancel(s_result_timer);
#ifndef PBL_PLATFORM_APLITE
  if (s_canned_timer) app_timer_cancel(s_canned_timer);
#endif
#ifndef PBL_PLATFORM_APLITE
  question_marquee_stop();
#endif
#ifndef PBL_PLATFORM_APLITE
  if (s_dictation) dictation_session_destroy(s_dictation);
#endif
  if (s_braille_font) fonts_unload_custom_font(s_braille_font);
#ifndef PBL_PLATFORM_APLITE
  window_destroy(s_canned_window);
#endif
  window_destroy(s_detail_window);
  window_destroy(s_list_window);
}

int main(void) {
  init();
  app_event_loop();
  deinit();
  return 0;
}

#endif // OC_STATUS_ANIMATION_TEST
