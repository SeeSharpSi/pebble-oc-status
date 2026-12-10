#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "../src/c/list-protocol.h"

int main(void) {
  const char packed[] = "7,5,3,2:ses_123café";
  OcListRowView row;
  assert(oc_list_decode_row(packed, sizeof(packed) - 1, &row));
  assert(row.id_len == 7);
  assert(row.name_len == 5);
  assert(row.flags == 3);
  assert(row.subagents == 2);
  assert(row.consumed == sizeof(packed) - 1);
  assert(memcmp(row.id, "ses_123", 7) == 0);
  assert(memcmp(row.name, "café", 5) == 0);
  assert(!oc_list_decode_row("2,3,1,0:se", 10, &row));
  assert(!oc_list_decode_row("x,3,1,0:sesname", 14, &row));

  const char valid_tuple[] = "rows\0";
  size_t payload_length;
  assert(oc_list_tuple_payload(valid_tuple, sizeof(valid_tuple) - 1, &payload_length));
  assert(payload_length == 4);
  const char early_nul[] = "x\0y\0";
  assert(!oc_list_tuple_payload(early_nul, sizeof(early_nul) - 1, &payload_length));
  assert(!oc_list_tuple_payload("truncated", 9, &payload_length));
  uint32_t metadata;
  assert(oc_list_parse_metadata_text("2147483647\0", 11, &metadata));
  assert(metadata == 2147483647u);
  assert(!oc_list_parse_metadata_text("-1\0", 3, &metadata));
  assert(!oc_list_parse_metadata_text("1junk\0", 6, &metadata));
  assert(!oc_list_parse_metadata_text("12", 2, &metadata));
  const char malformed_metadata[] = {'1', '\0', '2', '\0'};
  assert(!oc_list_parse_metadata_text(malformed_metadata, sizeof(malformed_metadata), &metadata));
  assert(!oc_list_parse_metadata_text("2147483648\0", 11, &metadata));

  OcListProtocolState state = {0};
  assert(oc_list_protocol_begin(&state, 10, 0, 2, 2));
  assert(!oc_list_protocol_finish(&state));
  assert(!oc_list_protocol_begin(&state, 10, 2, 2, 2));
  assert(!state.active);
  assert(oc_list_protocol_begin(&state, 11, 0, 2, 2));
  assert(!oc_list_protocol_begin(&state, 12, 1, 2, 2));
  assert(!state.active);
  assert(oc_list_protocol_begin(&state, 13, 0, 2, 2));
  assert(!oc_list_protocol_finish(&state));
  assert(oc_list_protocol_begin(&state, 13, 1, 2, 2));
  assert(oc_list_protocol_finish(&state));
  assert(!state.active);

  OcLegacyListState legacy = {0};
  assert(!oc_legacy_list_complete(&legacy));
  assert(!oc_legacy_list_row(&legacy, 0));
  assert(oc_legacy_list_begin(&legacy, -1) == false);
  assert(oc_legacy_list_begin(&legacy, OC_LEGACY_LIST_MAX_ROWS + 1) == false);
  assert(!legacy.active);
  assert(oc_legacy_list_begin(&legacy, 0));
  assert(oc_legacy_list_complete(&legacy));
  oc_legacy_list_reset(&legacy);
  assert(oc_legacy_list_begin(&legacy, 3));
  assert(oc_legacy_list_row(&legacy, 0) == OC_LEGACY_ROW_NEW);
  assert(oc_legacy_list_row(&legacy, 2) == OC_LEGACY_ROW_NEW);
  assert(!oc_legacy_list_complete(&legacy));
  assert(oc_legacy_list_row(&legacy, 0) == OC_LEGACY_ROW_DUPLICATE);
  assert(!oc_legacy_list_complete(&legacy));
  assert(oc_legacy_list_row(&legacy, 3) == OC_LEGACY_ROW_INVALID);
  assert(oc_legacy_list_row(&legacy, -1) == OC_LEGACY_ROW_INVALID);
  assert(oc_legacy_list_row(&legacy, 1) == OC_LEGACY_ROW_NEW);
  assert(oc_legacy_list_complete(&legacy));
  oc_legacy_list_reset(&legacy);
  assert(!oc_legacy_list_complete(&legacy));
  puts("watch list protocol harness passed");
  return 0;
}
