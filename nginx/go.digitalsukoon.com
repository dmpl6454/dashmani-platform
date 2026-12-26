# Tracked campaign links — go.digitalsukoon.com/<code> → the API's public redirect /v1/go/<code>
# (apps/api/src/routes/campaign-links.routes.ts). Brands' links get their own host on purpose:
# abuse reports, blocklists and phishing warnings act on a whole hostname, and the API host also
# serves every portal and the Facebook / YouTube connect flows.
#
# Install once (see CLAUDE.md "Tracked links"): Cloudflare A record `go` → the box (proxied), copy this
# file to /etc/nginx/sites-available/, link it into sites-enabled, `nginx -t && systemctl reload nginx`,
# then add TRACKED_LINK_BASE_URL=https://go.digitalsukoon.com to apps/api/.env and `pm2 restart api`.
# Until TRACKED_LINK_BASE_URL is set, production makes no tracked links and /go answers 404.

server {
    listen 443 ssl;
    server_name go.digitalsukoon.com;
    ssl_certificate /etc/ssl/cloudflare-cert.pem;
    ssl_certificate_key /etc/ssl/cloudflare-key.pem;
    server_tokens off;

    add_header X-Robots-Tag "noindex, nofollow" always;

    # The visitor's own IP, taken from Cloudflare's header only when the request really came from
    # Cloudflare (these ranges; check https://www.cloudflare.com/ips/ when updating). The API limits
    # and counts clicks per visitor; without this every visitor behind one Cloudflare edge looks like
    # one person. Applies to this site only.
    set_real_ip_from 173.245.48.0/20;
    set_real_ip_from 103.21.244.0/22;
    set_real_ip_from 103.22.200.0/22;
    set_real_ip_from 103.31.4.0/22;
    set_real_ip_from 141.101.64.0/18;
    set_real_ip_from 108.162.192.0/18;
    set_real_ip_from 190.93.240.0/20;
    set_real_ip_from 188.114.96.0/20;
    set_real_ip_from 197.234.240.0/22;
    set_real_ip_from 198.41.128.0/17;
    set_real_ip_from 162.158.0.0/15;
    set_real_ip_from 104.16.0.0/13;
    set_real_ip_from 104.24.0.0/14;
    set_real_ip_from 172.64.0.0/13;
    set_real_ip_from 131.0.72.0/22;
    set_real_ip_from 2400:cb00::/32;
    set_real_ip_from 2606:4700::/32;
    set_real_ip_from 2803:f800::/32;
    set_real_ip_from 2405:b500::/32;
    set_real_ip_from 2405:8100::/32;
    set_real_ip_from 2a06:98c0::/29;
    set_real_ip_from 2c0f:f248::/32;
    real_ip_header CF-Connecting-IP;
    add_header Strict-Transport-Security "max-age=31536000" always;

    # Only /<code> exists here (the alphabet and length of LINK_CODE_RE in packages/shared/src/campaign/links.ts;
    # any case — the API lowercases it).
    location ~* "^/([a-hj-km-np-z2-9]{6,12})$" {
        # A variable in proxy_pass sends exactly this URI (no query string is forwarded).
        proxy_pass http://127.0.0.1:4000/v1/go/$1;
        proxy_http_version 1.1;
        # The API trusts one proxy hop: it reads the visitor from the last X-Forwarded-For entry,
        # which is this nginx's $remote_addr — the real visitor, thanks to real_ip above.
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header User-Agent $http_user_agent;
        proxy_connect_timeout 5s;
        proxy_read_timeout 10s;
    }

    location = / { return 302 https://digitalsukoon.com/; }
    location / { return 404; }
}

server {
    listen 80;
    server_name go.digitalsukoon.com;
    return 301 https://go.digitalsukoon.com$request_uri;
}
