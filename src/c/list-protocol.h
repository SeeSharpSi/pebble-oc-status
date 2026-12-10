#ifndef OC_STATUS_LIST_PROTOCOL_H
#define OC_STATUS_LIST_PROTOCOL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <limits.h>
#include <string.h>

typedef struct {
  uint32_t snapshot;
  uint8_t next;
  uint8_t frames;
  uint8_t expected;
  bool active;
} OcListProtocolState;

// Legacy frames are not sequenced. Track which declared row indexes arrived so a dropped,
// duplicated late, or out-of-range row can never commit a partial or stale replacement list.
typedef struct {
  uint32_t seen;
  uint8_t expected;
  bool active;
} OcLegacyListState;

#define OC_LEGACY_LIST_MAX_ROWS 20
#define OC_LEGACY_ROW_INVALID 0
#define OC_LEGACY_ROW_NEW 1
#define OC_LEGACY_ROW_DUPLICATE 2

static __attribute__((noinline)) void oc_legacy_list_reset(OcLegacyListState *state) {
  if (!state) return;
  state->seen = 0;
  state->expected = 0;
  state->active = false;
}

static bool oc_legacy_list_begin(OcLegacyListState *state, int expected) {
  if (!state || expected < 0 || expected > OC_LEGACY_LIST_MAX_ROWS) {
    oc_legacy_list_reset(state);
    return false;
  }
  state->seen = 0;
  state->expected = (uint8_t)expected;
  state->active = true;
  return true;
}

static int oc_legacy_list_row(OcLegacyListState *state, int index) {
  if (!state || !state->active || index < 0 || index >= state->expected) {
    return OC_LEGACY_ROW_INVALID;
  }
  uint32_t bit = (uint32_t)1u << index;
  if (state->seen & bit) return OC_LEGACY_ROW_DUPLICATE;
  state->seen |= bit;
  return OC_LEGACY_ROW_NEW;
}

static bool oc_legacy_list_complete(const OcLegacyListState *state) {
  if (!state || !state->active) return false;
  uint32_t mask = ((uint32_t)1u << state->expected) - 1u;
  return (state->seen & mask) == mask;
}

#ifndef PBL_PLATFORM_APLITE

typedef struct {
  const char *id;
  const char *name;
  size_t id_len;
  size_t name_len;
  size_t consumed;
  uint8_t flags;
  uint8_t subagents;
} OcListRowView;

static bool oc_list_tuple_payload(const char *data, size_t tuple_length, size_t *length) {
  if (!data || !tuple_length || !length) return false;
  if (data[tuple_length - 1] != '\0' || memchr(data, '\0', tuple_length - 1)) return false;
  *length = tuple_length - 1;
  return true;
}

static bool oc_list_parse_metadata_text(const char *data, size_t tuple_length,
                                        uint32_t *value) {
  if (!data || !value || tuple_length < 2 || tuple_length > 11 ||
      data[tuple_length - 1] != '\0' ||
      memchr(data, '\0', tuple_length - 1)) return false;
  uint32_t number = 0;
  for (size_t i = 0; i + 1 < tuple_length; i++) {
    if (data[i] < '0' || data[i] > '9') return false;
    number = number * 10 + (uint32_t)(data[i] - '0');
    if (number > INT32_MAX) return false;
  }
  *value = number;
  return true;
}

static bool oc_list_uint(const char **cursor, const char *end, char delimiter, unsigned *value) {
  const char *p = *cursor;
  unsigned number = 0;
  if (p >= end || *p < '0' || *p > '9') return false;
  do {
    number = number * 10 + (unsigned)(*p++ - '0');
    if (number > 1024) return false;
  } while (p < end && *p >= '0' && *p <= '9');
  if (p >= end || *p != delimiter) return false;
  *cursor = p + 1;
  *value = number;
  return true;
}

static bool oc_list_decode_row(const char *data, size_t length, OcListRowView *row) {
  const char *p = data;
  const char *end = data + length;
  unsigned id_len, name_len, flags, subagents;
  if (!row || !oc_list_uint(&p, end, ',', &id_len) ||
      !oc_list_uint(&p, end, ',', &name_len) ||
      !oc_list_uint(&p, end, ',', &flags) ||
      !oc_list_uint(&p, end, ':', &subagents) ||
      flags > 255 || subagents > 255 ||
      (size_t)(end - p) < (size_t)id_len + name_len) return false;
  row->id = p;
  row->id_len = id_len;
  row->name = p + id_len;
  row->name_len = name_len;
  row->flags = (uint8_t)flags;
  row->subagents = (uint8_t)subagents;
  row->consumed = (size_t)(p - data) + id_len + name_len;
  return true;
}

static void oc_list_protocol_reset(OcListProtocolState *state) {
  state->active = false;
  state->next = 0;
}

static bool oc_list_protocol_begin(OcListProtocolState *state, uint32_t snapshot,
                                   int sequence, int frames, int expected) {
  if (!state || !snapshot || sequence < 0 || frames < 1 || frames > 20 ||
      sequence >= frames || expected < 0 || expected > 20) {
    if (state) oc_list_protocol_reset(state);
    return false;
  }
  if (sequence == 0) {
    state->snapshot = snapshot;
    state->next = 0;
    state->frames = (uint8_t)frames;
    state->expected = (uint8_t)expected;
    state->active = true;
  }
  if (!state->active || state->snapshot != snapshot || state->next != sequence ||
      state->frames != frames || state->expected != expected) {
    oc_list_protocol_reset(state);
    return false;
  }
  return true;
}

static bool oc_list_protocol_finish(OcListProtocolState *state) {
  if (!state || !state->active) return false;
  state->next++;
  if (state->next < state->frames) return false;
  state->active = false;
  return true;
}
#endif

#endif
