'use strict';

// Binary lexeme ids (from Jomini's LexemeId table).
const T = Object.freeze({
  EQUAL: 0x0001,
  OPEN: 0x0003,
  CLOSE: 0x0004,
  I32: 0x000c,
  F32: 0x000d,
  BOOL: 0x000e,
  QUOTED: 0x000f,
  U32: 0x0014,
  UNQUOTED: 0x0017,
  F64: 0x0167,
  RGB: 0x0243,
  U64: 0x029c,
  I64: 0x0317,
  LOOKUP_U8: 0x0d40,
  LOOKUP_U16: 0x0d3e,
  LOOKUP_U24: 0x0d41,
  LOOKUP_U32: 0x0d3f,
  LOOKUP_U8_ALT: 0x0d43,
  LOOKUP_U16_ALT: 0x0d44,
  LOOKUP_U24_ALT: 0x0d45,
  LOOKUP_U32_ALT: 0x0d46,
  LOOKUP_U8_SAV03: 0x0d5a,
  LOOKUP_U16_SAV03: 0x0d5b,
  LOOKUP_U24_SAV03: 0x0d5c,
  LOOKUP_U32_SAV03: 0x0d5d,
});

// Engine-level token ids observed on HOI4 1.19.2 binary saves.
// These are stable for a given game build; mod-added identifiers are stored as
// strings and therefore do not need to be listed here.
const K = Object.freeze({
  PLAYER: 0x2a35,
  DATE: 0x284a,
  VERSION: 0x00ee,
  DIFFICULTY: 0x299f,
  GAME_UNIQUE_ID: 0x3b80,
  SAVE_VERSION: 0x349d,
  MINOR_SAVE_VERSION: 0x41c4,
  MODS: 0x3769,
  DLCS: 0x2d1a,
  PROVINCES: 0x2830,
  STATES: 0x2e3b,
  COUNTRIES: 0x2d49,
  STATE_OWNER: 0x283e,
  STATE_CONTROLLER: 0x283f,
  VARIABLES: 0x2a4a,
});

const LOOKUP_WIDTH = Object.freeze({
  [T.LOOKUP_U8]: 1,
  [T.LOOKUP_U16]: 2,
  [T.LOOKUP_U24]: 3,
  [T.LOOKUP_U32]: 4,
  [T.LOOKUP_U8_ALT]: 1,
  [T.LOOKUP_U16_ALT]: 2,
  [T.LOOKUP_U24_ALT]: 3,
  [T.LOOKUP_U32_ALT]: 4,
  [T.LOOKUP_U8_SAV03]: 1,
  [T.LOOKUP_U16_SAV03]: 2,
  [T.LOOKUP_U24_SAV03]: 3,
  [T.LOOKUP_U32_SAV03]: 4,
});

const HEADER = Buffer.from('HOI4bin', 'ascii');

module.exports = { T, K, LOOKUP_WIDTH, HEADER };
