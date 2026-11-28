#!/data/data/com.termux/files/usr/bin/bash
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1 || ! command -v ffmpeg >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1 \
   || [ ! -f "$PREFIX/share/fonts/TTF/DejaVuSans-Bold.ttf" ] || [ ! -d node_modules ]; then
  echo "Instalando lo necesario (solo pasa la primera vez)..."
  pkg update -y && pkg install -y nodejs ffmpeg git ttf-dejavu || exit 1
  npm install || exit 1
fi

termux-wake-lock 2>/dev/null

while true; do
  node index.js "$@"
  code=$?
  [ "$code" -eq 2 ] && break
  echo "El bot se detuvo (código $code). Reiniciando en 5 segundos... (Ctrl+C para salir)"
  sleep 5
done
