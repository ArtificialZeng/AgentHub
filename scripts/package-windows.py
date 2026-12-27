#!/usr/bin/env python3
"""Build the Windows package of the hub: dist/AgentHub-Windows-<version>.zip

  python3 scripts/package-windows.py <node-vX-win-x64.zip>

The zip holds everything the hub needs (its own Node, the source, the dependencies) plus the .cmd files a person
double-clicks. Nothing is installed on the Windows computer: the folder runs from wherever it is unpacked.
File names inside the zip are UTF-8 (Python sets the flag Windows needs to show Chinese names correctly).
"""
import json, os, shutil, sys, zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
node_zip = sys.argv[1] if len(sys.argv) > 1 else ''
if not os.path.isfile(node_zip):
    sys.exit('usage: package-windows.py <node-vX-win-x64.zip>  (the official Windows build of Node >= 25 from nodejs.org)')

version = json.load(open(os.path.join(ROOT, 'package.json')))['version']
name = f'AgentHub-Windows-{version}'
out_dir = os.path.join(ROOT, 'dist', name)
shutil.rmtree(out_dir, ignore_errors=True)
os.makedirs(os.path.join(out_dir, 'node'))

# 1. Node itself: only node.exe is needed (no npm)
with zipfile.ZipFile(node_zip) as z:
    exe = [n for n in z.namelist() if n.endswith('/node.exe') and n.count('/') == 1]
    if not exe: sys.exit('node.exe not found in ' + node_zip)
    with z.open(exe[0]) as src, open(os.path.join(out_dir, 'node', 'node.exe'), 'wb') as dst: shutil.copyfileobj(src, dst)
    lic = [n for n in z.namelist() if n.endswith('/LICENSE') and n.count('/') == 1]
    if lic:
        with z.open(lic[0]) as src, open(os.path.join(out_dir, 'node', 'LICENSE'), 'wb') as dst: shutil.copyfileobj(src, dst)

# 2. the hub
app = os.path.join(out_dir, 'app')
skip = shutil.ignore_patterns('.DS_Store', '.bin', '*.map', 'native')  # native/ = the macOS helper for Muse
for d in ('src', 'web', 'assets'):
    if os.path.isdir(os.path.join(ROOT, d)): shutil.copytree(os.path.join(ROOT, d), os.path.join(app, d), ignore=skip, symlinks=False)
# only what the hub runs with, not the tools it is developed with
for path, info in json.load(open(os.path.join(ROOT, 'package-lock.json')))['packages'].items():
    if path.startswith('node_modules/') and not info.get('dev') and '/node_modules/' not in path and os.path.isdir(os.path.join(ROOT, path)):
        shutil.copytree(os.path.join(ROOT, path), os.path.join(app, path), ignore=skip, symlinks=False)
for fn in ('LICENSE', 'THIRD_PARTY_NOTICES.md'): shutil.copy(os.path.join(ROOT, fn), out_dir)
os.makedirs(os.path.join(app, 'scripts'))
shutil.copy(os.path.join(ROOT, 'scripts', 'win-setup.ts'), os.path.join(app, 'scripts'))
shutil.copy(os.path.join(ROOT, 'package.json'), app)

# 3. what the person double-clicks. The files themselves are plain ASCII with CRLF; only their names are Chinese.
def cmd(file, arg, title):
    body = ['@echo off', 'chcp 65001 >nul', f'title AgentHub - {title}',
            f'"%~dp0node\\node.exe" --disable-warning=ExperimentalWarning "%~dp0app\\scripts\\win-setup.ts" {arg}',
            'echo.', 'pause', '']
    with open(os.path.join(out_dir, file), 'w', newline='') as f: f.write('\r\n'.join(body))
cmd('1 启动并配对手机.cmd', 'start', 'start')
cmd('2 开机自动启动-开启.cmd', 'autostart-on', 'autostart on')
cmd('3 开机自动启动-关闭.cmd', 'autostart-off', 'autostart off')
cmd('4 停止 AgentHub.cmd', 'stop', 'stop')
cmd('5 查看状态.cmd', 'status', 'status')

readme = open(os.path.join(ROOT, 'scripts', 'windows-readme.txt'), encoding='utf-8').read().replace('{VERSION}', version)
with open(os.path.join(out_dir, '使用说明.txt'), 'w', encoding='utf-8-sig', newline='') as f: f.write(readme.replace('\r\n', '\n').replace('\n', '\r\n'))

# 4. zip
zip_path = os.path.join(ROOT, 'dist', name + '.zip')
if os.path.exists(zip_path): os.remove(zip_path)
count = 0
with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for base, _dirs, files in os.walk(out_dir):
        for fn in files:
            full = os.path.join(base, fn)
            z.write(full, os.path.join(name, os.path.relpath(full, out_dir)))
            count += 1
print(f'{zip_path}  ({os.path.getsize(zip_path) / 1048576:.1f} MB, {count} files)')
