'use strict';

// 来源 common/scripted_guis/_documentation.md。
// selected_state_context 的注释同时写了 country 和选中州。按本阶段约定对到选中的州。
const contexts = {
  player_context: { scope: 'country', player: true },
  selected_country_context: { scope: 'country' },
  selected_state_context: { scope: 'state' },
  diplomacy_target_context: { scope: 'country' },
  decision_category: { scope: 'country', player: true },
  national_focus_context: { scope: 'country' },
  country_mapicon: { scope: 'country' },
  state_mapicon: { scope: 'state' },
  // common/scripted_diplomatic_actions/scripted_diplomatic_actions.txt 说明 ROOT 是行动发起国。
  diplomatic_action: { scope: 'country' },
};

module.exports = { contexts };
