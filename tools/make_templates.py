#!/usr/bin/env python3
"""Turn slicer-written projects into compact settings templates for src/core/templates.

Slice any small model once with 1, 2 and 4 filaments for a printer and save each
project as <dir>/t_<printer>_<n>/r.3mf (n = 1, 2, 4), then run:
    tools/make_templates.py <dir>
Values that repeat per filament go into "each"; everything else into "same".
"""
import json, os, sys, zipfile

OUT = os.path.join(os.path.dirname(__file__), '..', 'src', 'core', 'templates')
DERIVED = {'filament_self_index', 'filament_colour', 'filament_colour_type', 'filament_multi_colour', 'flush_volumes_matrix', 'flush_volumes_vector',
           'different_settings_to_system', 'inherits_group', 'filament_map', 'wipe_tower_x', 'wipe_tower_y'}

def settings(folder, printer, n):
    with zipfile.ZipFile(f'{folder}/t_{printer}_{n}/r.3mf') as z:
        model = z.read('3D/3dmodel.model').decode()
        app = model.split('name="Application">')[1].split('<')[0]
        return app, json.loads(z.read('Metadata/project_settings.config'))

for printer, name in {'p2s': 'bambu-p2s', 'x2d': 'bambu-x2d', 'h2c': 'bambu-h2c', 'h3c': 'bambu-h3c', 'u1': 'snapmaker-u1'}.items():
    app, one = settings(sys.argv[1], printer, 1)
    two, four = settings(sys.argv[1], printer, 2)[1], settings(sys.argv[1], printer, 4)[1]
    same, each = {}, {}
    for k, v in four.items():
        a, b = one.get(k), two.get(k)
        if k in DERIVED: continue
        if a == b == v: same[k] = v
        elif isinstance(a, list) and b == a * 2 and v == a * 4: each[k] = a
        else: raise SystemExit(f'{printer}: {k} does not follow the filament count')
    variants = len(one['filament_self_index'])
    json.dump({'app': app, 'variants': variants, 'same': same, 'each': each}, open(f'{OUT}/{name}.json', 'w'), indent=0, sort_keys=True)
    print(name, app, len(same), len(each), 'variants', variants)
