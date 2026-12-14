#!/usr/bin/env bash
# Keeps a fresh WAHA pairing QR in ./media/qr/qr.png until the session is WORKING.
# Open ./media/qr/qr.html in a browser and scan it from the phone (Linked devices).
# Usage: bash waha/qr-watch.sh [session] [max-minutes]
set -u
cd "$(dirname "$0")"
SESSION="${1:-logan}"
MAX_MIN="${2:-15}"
API="http://127.0.0.1:3100"
KEY="$(grep '^WAHA_API_KEY=' .env | cut -d= -f2)"
OUT="media/qr"
mkdir -p "$OUT"

cat > "$OUT/qr.html" <<'HTML'
<!doctype html>
<html lang="he" dir="rtl">
<meta charset="utf-8">
<meta http-equiv="refresh" content="4">
<title>Logan QR</title>
<body style="font-family:system-ui,sans-serif;text-align:center;background:#111;color:#eee;padding:24px">
  <h2>סריקת QR ל-Logan דרך WAHA</h2>
  <p>בטלפון של Logan: מכשירים מקושרים ← קישור מכשיר</p>
  <p id="s" style="font-size:20px">טוען...</p>
  <img id="q" alt="" style="background:#fff;padding:16px;border-radius:12px;max-width:420px;width:90%">
  <script src="status.js"></script>
</body>
</html>
HTML

status_js() { # $1 = text, $2 = show qr (1/0)
  local img="document.getElementById('q').style.display='none';"
  [ "$2" = "1" ] && img="document.getElementById('q').src='qr.png?t='+Date.now();"
  printf "document.getElementById('s').textContent=%s;%s\n" "\"$1\"" "$img" > "$OUT/status.js"
}

status_js "מתחיל..." 0
END=$(( $(date +%s) + MAX_MIN * 60 ))
while [ "$(date +%s)" -lt "$END" ]; do
  ST=$(curl -s -m 6 -H "X-Api-Key: $KEY" "$API/api/sessions/$SESSION" | grep -oE '"status":"[A-Z_]+"' | head -1 | cut -d'"' -f4)
  case "$ST" in
    WORKING)
      status_js "מחובר! אפשר לסגור את הדף." 0
      echo "CONNECTED"
      exit 0 ;;
    SCAN_QR_CODE)
      if curl -s -m 8 -f -H "X-Api-Key: $KEY" -o "$OUT/qr.tmp" "$API/api/$SESSION/auth/qr?format=image"; then
        mv -f "$OUT/qr.tmp" "$OUT/qr.png"
        status_js "סרוק את הקוד (מתחדש אוטומטית)" 1
      fi ;;
    FAILED|STOPPED)
      status_js "מחדש את הקוד..." 0
      curl -s -m 15 -X POST -H "X-Api-Key: $KEY" "$API/api/sessions/$SESSION/restart" > /dev/null ;;
    *)
      status_js "ממתין ל-WAHA... (${ST:-אין תשובה})" 0 ;;
  esac
  sleep 3
done
status_js "הזמן נגמר. בקש להריץ שוב." 0
echo "TIMEOUT last_status=${ST:-none}"
exit 2
