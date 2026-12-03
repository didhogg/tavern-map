# Generate the HOI4 Live Tools telemetry mod (mod/hoi4live_telemetry) for the
# playset enabled in <user dir>/dlc_load.json, with the generator's normal mode
# (campaign=False keeps the other mods enabled; the watch list carries over).
#
# Focus observation. The generator watches the player's own focus tree every day and
# lists the trees it may meet. When all of the playset's trees fit the generator's
# limits they are all listed. When they do not (TNO: 457 trees, limit 256), the trees
# that belong to the player's country are listed instead - the trees whose own
# `country` rules name the player's tag, plus the tree the latest save shows - which
# is what the player can ever see (user decision U9 = A, 2026-12-02). If the player's
# country is not known yet (no save), or even its trees do not fit, focus observation
# stays off and the result says so; nothing is cut down silently.
#
# Run by the bridge (src/v2/telemetryMod.js) with PYTHONPATH = Live Tools + its
# dependencies. Prints one JSON line with the result.

import argparse
import json
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--user-dir', required=True)
    parser.add_argument('--game-dir', required=True)
    parser.add_argument('--game-version', default=None)
    parser.add_argument('--player-tag', default=None)
    parser.add_argument('--player-tree', default=None)
    args = parser.parse_args()

    from hoi4_live.errors import ToolError
    from hoi4_live.gamedata import focus as focus_data
    from hoi4_live.telemetry import focus as focus_telemetry
    from hoi4_live.telemetry import modgen

    idx = focus_data.index(args.game_dir, modgen.mod_paths(args.user_dir))
    full = {tree: sorted(focus_data.tree_focuses(idx, tree)) for tree in idx['trees']}
    tag = (args.player_tag or '').strip().upper() or None
    try:
        focus_telemetry.catalog(full)
        focuses = full
        scope = {'mode': 'all', 'trees': len(full), 'focuses': sum(len(v) for v in full.values())}
    except ToolError as over:
        scope = {'mode': 'none', 'allTrees': len(full), 'allFocuses': sum(len(v) for v in full.values()), 'limit': str(over)}
        focuses = {}
        if not tag:
            scope['reason'] = 'player_country_unknown'
        else:
            mine = {tree: ids for tree, ids in full.items()
                    if focus_data.tree_score(idx['trees'][tree], tag)[1] or tree == args.player_tree}
            try:
                focus_telemetry.catalog(mine)
                focuses = mine
                scope = {'mode': 'player', 'tag': tag, 'trees': sorted(mine), 'focuses': sum(len(v) for v in mine.values()),
                         'allTrees': len(full), 'limit': str(over)}
            except ToolError as still:
                scope.update({'reason': 'player_trees_over_limit_needs_decision', 'tag': tag, 'playerTrees': len(mine), 'detail': str(still)})
    manifest = modgen.generate(args.user_dir, args.game_dir, game_version=args.game_version or None,
                               watch=None, campaign=False, focuses=focuses)
    observation = {'all': 'enabled', 'player': 'player_trees'}.get(scope['mode'], scope.get('reason', 'off'))
    print(json.dumps({
        'generation': manifest['generation'],
        'gameVersion': manifest.get('game_version'),
        'resources': len(manifest.get('resources') or []),
        'equipment': len(manifest.get('equipment') or []),
        'techs': len(manifest.get('techs') or []),
        'focusTrees': len(manifest.get('focuses') or {}),
        'focusObservation': observation,
        'focusScope': scope,
        'watch': sum(len(v) for v in (manifest.get('watch') or {}).values()),
    }, ensure_ascii=False))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:  # reported to the bridge as the last stderr line
        print(f'{type(error).__name__}: {error}', file=sys.stderr)
        sys.exit(1)
