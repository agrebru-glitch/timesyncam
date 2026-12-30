# Сборка для macOS и добавление в релиз

Релиз на GitHub собирается для Windows. Версия для Mac с Apple Silicon собирается на самом Mac и докладывается в тот же релиз. Подпись — ad-hoc, сертификаты Apple не нужны.

Нужны: Xcode Command Line Tools, Node.js LTS, Git и `gh`, вошедший в GitHub (`gh auth status`). Mac с процессором Apple Silicon. Первая сборка FFmpeg занимает несколько минут.

## Сборка

Метка версии — та, что указана в релизе:

```bash
set -euo pipefail
TAG=v0.5.7
git clone --depth 1 --branch "$TAG" https://github.com/agrebru-glitch/timesyncam.git timesyncam-mac
cd timesyncam-mac
npm ci
npm run typecheck
FFMPEG_VERSION=n9.0.2 scripts/build-ffmpeg-mac.sh bin
rm -f build/licenses/FFmpeg-LGPL-3.0.txt
bin/ffprobe -version | head -n 1
probe=$(bin/ffprobe -version)
if echo "$probe" | grep -E -- '--enable-(gpl|nonfree)'; then echo 'Проверьте лицензию FFmpeg'; exit 1; fi
for file in bin/ffmpeg bin/ffprobe; do test "$(lipo -archs "$file")" = arm64; done
PATH="$PWD/bin:$PATH" npm test
npm run build
npx electron-builder --mac --arm64 --publish never
```

Проверка архитектуры должна подтвердить `arm64` для обоих файлов. Дождитесь окончания всех тестов без ошибок. Если что-то из этого не так, в релиз не докладывать.

## Проверка программы

```bash
app=$(ls -d release/mac*/TimesynCam.app)
codesign --verify --deep --strict --verbose=2 "$app"
"$app/Contents/Resources/bin/ffprobe" -version | head -n 1
ls "$app/Contents/Resources/licenses"
mkdir -p smoke/cam1 smoke/cam2
bin/ffmpeg -v error -f lavfi -i testsrc2=size=1280x720:rate=25 -f lavfi -i "sine=frequency=440:sample_rate=48000" -t 6 -c:v mpeg4 -q:v 5 -c:a aac -timecode 10:00:00:00 smoke/cam1/A001.MP4
bin/ffmpeg -v error -f lavfi -i testsrc=size=1280x720:rate=25 -f lavfi -i "sine=frequency=440:sample_rate=48000" -t 6 -c:v prores_ks -profile:v 0 -c:a pcm_s16le -timecode 10:00:02:00 smoke/cam2/B001.MOV
SYNC_AUTOLOAD="$PWD/smoke/cam1|$PWD/smoke/cam2" SYNC_AUTOSYNC=1 SYNC_SHOT="$PWD/smoke/window.png" SYNC_SHOT_DELAY=15000 "$app/Contents/MacOS/TimesynCam"
ls -la smoke/window.png
```

Программа сама закроется примерно через 15 секунд и оставит снимок окна `smoke/window.png`. На снимке должны быть обе камеры на таймлинии.

## Добавление в релиз

```bash
repo=agrebru-glitch/timesyncam
dmg="release/TimesynCam-${TAG#v}-mac-arm64.dmg"
test -s "$dmg"
hdiutil verify "$dmg"
test "$(git rev-parse HEAD)" = "$(git rev-parse "$TAG^{commit}")"
mkdir sums
gh release download "$TAG" -R "$repo" -p SHA256SUMS.txt -D sums
cp sums/SHA256SUMS.txt sums/windows.txt
if grep -Fq "$(basename "$dmg")" sums/windows.txt; then exit 1; fi
(cd release && shasum -a 256 "$(basename "$dmg")") >> sums/SHA256SUMS.txt
gh release upload "$TAG" -R "$repo" "$dmg"
gh release upload "$TAG" -R "$repo" sums/SHA256SUMS.txt --clobber
gh release view "$TAG" -R "$repo" --json assets --jq '.assets[] | [.name,.digest] | @tsv'
```

Сверьте имена и SHA-256 всех трёх сборок с опубликованным списком. В нём должна быть одна строка на каждый файл. Если DMG уже загружен, проверьте его контрольную сумму перед любыми дальнейшими действиями. Установщик и ZIP Windows оставьте без изменений.

В ветке `main` обновите ссылки для macOS в README.md и site/index.html, а также раздел «Скачать» в .github/release-notes/v0.5.7.md и в самом релизе. Проверьте кнопки на обеих языковых версиях сайта. Тег остаётся на исходном коммите выпуска.
