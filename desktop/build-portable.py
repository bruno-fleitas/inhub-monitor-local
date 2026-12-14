#!/usr/bin/env python3
"""Arma la carpeta portable "Monitor Inhub" (Windows x64).

Uso: python3 desktop/build-portable.py <carpeta_motor_electron> <salida.zip>
  <carpeta_motor_electron>: Electron para Windows x64 ya descomprimido (electron.exe + dlls + locales).
Copia el motor, renombra el .exe, ajusta los fusibles de seguridad y pone el monitor en resources/app.
"""
import os, sys, shutil, zipfile, json

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_ITEMS = ['index.html', 'css', 'js', 'workers', 'vendor', '.env', 'ocasa.png', 'cymonday.png']
APP_NAME = 'Monitor Inhub'

def set_fuses(exe_path):
    # Fusibles de Electron (orden fijo v1). 0x30=OFF 0x31=ON
    wanted = {0: 0x30, 1: 0x31, 2: 0x30, 3: 0x30}  # RunAsNode OFF, cifrado de cookies ON, NODE_OPTIONS OFF, --inspect OFF
    data = bytearray(open(exe_path, 'rb').read())
    s = b'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'; i = data.find(s)
    if i < 0: print('  (sin sentinela de fusibles; se dejan como están)'); return
    base = i + len(s) + 2
    for idx, val in wanted.items():
        if data[base + idx] in (0x30, 0x31): data[base + idx] = val
    open(exe_path, 'wb').write(data)

def main():
    runtime, out_zip = sys.argv[1], sys.argv[2]
    stage = os.path.join(os.path.dirname(os.path.abspath(out_zip)), '_stage')
    shutil.rmtree(stage, ignore_errors=True)
    dest = os.path.join(stage, APP_NAME)
    # 1) motor
    os.makedirs(dest, exist_ok=True)
    exe_src = None
    for name in os.listdir(runtime):
        p = os.path.join(runtime, name)
        if name == 'resources':
            continue
        if name.lower().endswith('.exe') and os.path.getsize(p) > 50_000_000:
            exe_src = p; continue
        (shutil.copytree if os.path.isdir(p) else shutil.copy2)(p, os.path.join(dest, name))
    if not exe_src: sys.exit('No encontré el ejecutable de Electron en ' + runtime)
    exe = os.path.join(dest, APP_NAME + '.exe'); shutil.copy2(exe_src, exe); set_fuses(exe)
    # 2) app
    app = os.path.join(dest, 'resources', 'app'); os.makedirs(os.path.join(app, 'web'))
    for f in ['main.js', 'preload.js', 'package.json']:
        shutil.copy2(os.path.join(ROOT, 'desktop', f), app)
    for item in WEB_ITEMS:
        src = os.path.join(ROOT, item)
        if not os.path.exists(src): continue
        (shutil.copytree if os.path.isdir(src) else shutil.copy2)(src, os.path.join(app, 'web', item))
    shutil.copy2(os.path.join(ROOT, 'desktop', 'LEEME.txt'), os.path.join(dest, 'LEEME.txt'))
    # 3) zip
    with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for base, _, files in os.walk(stage):
            for f in files:
                full = os.path.join(base, f); z.write(full, os.path.relpath(full, stage))
    shutil.rmtree(stage, ignore_errors=True)
    print('Listo:', out_zip, round(os.path.getsize(out_zip) / 1e6, 1), 'MB')

main()
