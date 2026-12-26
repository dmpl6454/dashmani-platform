#!/bin/bash
# One-time server setup for tracked campaign links (go.digitalsukoon.com → the API's /v1/go/<code>,
# 2026-12-14). Run on the production box as root AFTER the marketplace code is deployed to main.
#
#   Step 1:  sudo bash /opt/dashmani-platform/scripts/setup-go-links.sh
#            Installs nginx/go.digitalsukoon.com (tested before it stays enabled) and prints the
#            Cloudflare DNS step.
#   Step 2:  add the Cloudflare record it names, then
#            sudo bash /opt/dashmani-platform/scripts/setup-go-links.sh --enable
#            Checks that https://go.digitalsukoon.com/ answers through Cloudflare, and only then appends
#            TRACKED_LINK_BASE_URL=https://go.digitalsukoon.com to apps/api/.env (backup first,
#            append-only) and tells you to `pm2 restart api`.
#
# Why two steps: approval writes the tracked link into the post text of every account. If the API
# made links before the host resolved, those posts would carry dead links. Until the key is set,
# production makes no tracked links (coupons still work) and /v1/go answers 404.
# It does NOT restart any pm2 process. Re-running it is safe: a key that is present is left as is.
set -euo pipefail

APP_DIR="/opt/dashmani-platform"
SITE="go.digitalsukoon.com"
ENV_FILE="$APP_DIR/apps/api/.env"
ENABLE=0
[ "${1:-}" = "--enable" ] && ENABLE=1

for f in /etc/ssl/cloudflare-cert.pem /etc/ssl/cloudflare-key.pem; do
  [ -f "$f" ] || { echo "Missing $f (Cloudflare origin certificate)"; exit 1; }
done

echo "==> nginx site $SITE"
# ⚠️ Test BEFORE leaving the site enabled: a broken file left in sites-enabled does not stop the
# running nginx, but the NEXT reload by anyone would fail for every site on this box. On a failed
# test everything this script changed is put back exactly as it was.
if [ -d /etc/nginx/sites-available ]; then
  TARGET="/etc/nginx/sites-available/$SITE"
  ENABLED="/etc/nginx/sites-enabled/$SITE"
else
  TARGET="/etc/nginx/conf.d/$SITE.conf"
  ENABLED="$TARGET"
fi
NGX_BACKUP=""
if [ -e "$TARGET" ]; then
  NGX_BACKUP="$(mktemp)"
  cp -p "$TARGET" "$NGX_BACKUP"
fi
LINK_EXISTED=0
if [ "$ENABLED" != "$TARGET" ] && [ -L "$ENABLED" ]; then LINK_EXISTED=1; fi
cp "$APP_DIR/nginx/$SITE" "$TARGET"
[ "$ENABLED" = "$TARGET" ] || ln -sf "$TARGET" "$ENABLED"

if ! nginx -t; then
  if [ -n "$NGX_BACKUP" ]; then
    cp -p "$NGX_BACKUP" "$TARGET"
  else
    rm -f "$TARGET"
  fi
  [ "$LINK_EXISTED" = 1 ] || [ "$ENABLED" = "$TARGET" ] || rm -f "$ENABLED"
  echo "nginx -t failed — the $SITE site was put back exactly as it was before this run; nothing was reloaded."
  echo "If the failure names a DIFFERENT site, that one is broken on its own. Fix it (or nginx/$SITE) and re-run."
  exit 1
fi
[ -n "$NGX_BACKUP" ] && rm -f "$NGX_BACKUP"
systemctl reload nginx || nginx -s reload
echo "    nginx now answers $SITE (/<code> → the API, / → digitalsukoon.com, anything else → 404)"

# The redirect through this box (no DNS needed): the root must answer 302 to the website.
LOCAL_CODE="$(curl -sk -o /dev/null -w '%{http_code}' --resolve "$SITE:443:127.0.0.1" "https://$SITE/" || true)"
echo "    local check: https://$SITE/ → $LOCAL_CODE (expected 302)"

if [ "$ENABLE" = "0" ]; then
  cat <<EOF

==> Next (once)
 1. Cloudflare → digitalsukoon.com zone → DNS: add an A record 'go' → this server's IP
    (172.105.53.101), proxied (orange cloud). SSL mode stays Full (strict) with the same origin
    certificate the other subdomains use — its names: $(openssl x509 -in /etc/ssl/cloudflare-cert.pem -noout -ext subjectAltName 2>/dev/null | tail -n +2 | tr -d ' ' || echo '(could not read)')
    (the certificate must cover go.digitalsukoon.com, e.g. through *.digitalsukoon.com).
 2. Then run:  sudo bash $APP_DIR/scripts/setup-go-links.sh --enable
EOF
  exit 0
fi

echo "==> Public check through Cloudflare"
PUBLIC_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "https://$SITE/" || true)"
if [ "$PUBLIC_CODE" != "302" ]; then
  echo "    https://$SITE/ answered '$PUBLIC_CODE' (expected 302 from this box)."
  echo "    The DNS record is missing, not proxied yet, or the certificate does not cover $SITE."
  echo "    Nothing was added to apps/api/.env. Fix that and run --enable again."
  exit 1
fi
echo "    https://$SITE/ → 302 through Cloudflare"

echo "==> apps/api/.env TRACKED_LINK_BASE_URL"
[ -f "$ENV_FILE" ] || { echo "Missing $ENV_FILE"; exit 1; }
if grep -q "^TRACKED_LINK_BASE_URL=." "$ENV_FILE"; then
  echo "    TRACKED_LINK_BASE_URL: already set (left as is)"
  exit 0
fi
if grep -q "^TRACKED_LINK_BASE_URL=" "$ENV_FILE"; then
  echo "    TRACKED_LINK_BASE_URL is present but EMPTY — left as is; fill it in by hand with https://$SITE"
  echo "    (a second line would be ambiguous), then: pm2 restart api"
  exit 1
fi
BACKUP="$ENV_FILE.bak-go-links-$(date +%Y%m%d-%H%M%S)"
cp -p "$ENV_FILE" "$BACKUP"
chmod 600 "$BACKUP"
# ⚠️ Append only (`>>`) on a fresh line: a single `>` would truncate the file and wipe every secret
# in it, and the leading \n keeps the key from joining a last line that has no trailing newline.
printf '\n%s=%s\n' "TRACKED_LINK_BASE_URL" "https://$SITE" >> "$ENV_FILE"
echo "    TRACKED_LINK_BASE_URL: added (backup of the previous file: $BACKUP)"

cat <<EOF

==> Last step
 Restart the API so it reads the key:  pm2 restart api
 From then on, campaigns approved with a landing link get one tracked link per account.
 Campaigns approved earlier have none (links are made at approval). To check one, open a campaign
 approved after the restart in the staff portal and click an account's link: it must open the
 brand's page with utm_source / utm_medium=creator / utm_campaign / utm_content added.
EOF
