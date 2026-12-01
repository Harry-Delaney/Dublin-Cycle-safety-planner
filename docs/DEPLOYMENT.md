# Deploying to an Azure VM (Ubuntu 24.04)

These steps run Cycle Safe on one Azure virtual machine with Docker Compose, with HTTPS from
Let's Encrypt. Production uses `docker-compose.yml` **plus** `docker-compose.prod.yml`. Local
development uses `docker-compose.yml` on its own and isn't affected by any of this.

In the steps below:
- `cyclesafe.example.ie` is the domain. Replace it everywhere with yours.
- `azureuser` is the VM's admin user, and the project is cloned to `/home/azureuser/Dublin-Cycle-safety-planner`.

## 1. Create the VM

In the Azure portal, create a **Virtual machine**:
- **Image:** Ubuntu Server 24.04 LTS
- **Size:** at least **B2s** (2 vCPU, 4 GB RAM). Building the GDAL image runs out of memory on 1 GB sizes.
- **Authentication:** SSH public key, username `azureuser`
- **Inbound ports (network security group):**
  - **22:** your own IP address only (edit the rule after creation if needed)
  - **80 and 443:** from anywhere. Port 80 is needed for the certificate check and the redirect to HTTPS.
- **Don't open 5432 or 5050.** The database and pgAdmin are never exposed (see step 11).

Give the VM a name the certificate can use. Either:
- add an **A record** for `cyclesafe.example.ie` at your DNS provider pointing to the VM's public IP, or
- set a **DNS name label** on the VM's public IP (Public IP address > Configuration), which gives
  `yourlabel.<region>.cloudapp.azure.com`. Use that as the domain below.

Check it resolves before going on:
```bash
nslookup cyclesafe.example.ie
```

## 2. Install Docker and the Compose plugin

SSH in (`ssh azureuser@cyclesafe.example.ie`), then install Docker from Docker's own repository.
Ubuntu's `docker.io` package has an older Compose, and `docker-compose.prod.yml` needs Compose
2.24.4 or later for `!override`.

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# Run docker without sudo (takes effect after logging out and back in)
sudo usermod -aG docker azureuser
exit
```

SSH in again and check:
```bash
docker run --rm hello-world
docker compose version      # must be v2.24.4 or later
```

## 3. Clone the project

```bash
cd ~
git clone https://github.com/Harry-Delaney/Dublin-Cycle-safety-planner.git
cd Dublin-Cycle-safety-planner
```

## 4. Create `.env`

```bash
cp .env.example .env
nano .env
```

Set:
- `DJANGO_SECRET_KEY`: a new key. Generate one with `python3 -c "import secrets; print(secrets.token_urlsafe(50))"`.
- `POSTGRES_PASSWORD`, `PGADMIN_DEFAULT_EMAIL`, `PGADMIN_DEFAULT_PASSWORD`: strong values, different from your local ones.
- `DEMO_USER_PASSWORD`: keep it to create the demo account, or leave it empty for no demo account.
- The production section, uncommented, with your domain. Delete the earlier local lines with the same names (`DJANGO_DEBUG`, `DJANGO_ALLOWED_HOSTS`, `DJANGO_HTTPS`), so each setting appears once:
  ```
  DOMAIN=cyclesafe.example.ie
  DJANGO_DEBUG=False
  DJANGO_HTTPS=True
  DJANGO_ALLOWED_HOSTS=cyclesafe.example.ie
  DJANGO_CSRF_TRUSTED_ORIGINS=https://cyclesafe.example.ie
  ```

Then make the file readable by you only:
```bash
chmod 600 .env
```

## 5. Get the HTTPS certificate

Nginx isn't running yet, so certbot can briefly use port 80 itself (`--standalone`):

```bash
sudo apt-get install -y certbot
sudo mkdir -p /var/www/certbot
sudo certbot certonly --standalone -d cyclesafe.example.ie \
  -m you@example.com --agree-tos --no-eff-email
```

The certificate is saved in `/etc/letsencrypt/live/cyclesafe.example.ie/`.
`docker-compose.prod.yml` mounts `/etc/letsencrypt` into Nginx read-only, and `nginx/prod.conf`
reads `fullchain.pem` and `privkey.pem` from there.

## 6. Start the stack

```bash
cd ~/Dublin-Cycle-safety-planner
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
```

The first build takes a few minutes. When the web container starts, it runs `migrate` and
`collectstatic` on its own.

Check:
```bash
curl -I http://cyclesafe.example.ie      # 301 to https://
curl -I https://cyclesafe.example.ie     # HTTP/2 200 with a strict-transport-security header
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec web python manage.py check --deploy
```

`check --deploy` should report only `security.W021` (HSTS preload isn't set). That is on
purpose, as preloading is hard to undo.

## 7. Load the data and create an admin

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec web python manage.py load_all_data
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec web python manage.py createsuperuser
```

Open `https://cyclesafe.example.ie`. The map, login and `/admin/` should all work over HTTPS.

## 8. Renew the certificate automatically

Let's Encrypt certificates last 90 days. The certificate was issued with `--standalone`, so
renewal also needs port 80 free. The pre-hook stops Nginx and the post-hook starts it again.
Hooks only run when a certificate is actually due, about once every 60 days, so the site is down
for a few seconds at most.

Ubuntu's certbot package has its own timer, which would try to renew without these hooks and fail.
Turn it off and use a cron job instead:

The hooks use full file paths instead of `cd` first, because certbot checks that a hook's first word is a program in the `PATH` and rejects `cd`, which is built into the shell. Compose still reads `.env` from the first file's folder.

```bash
sudo systemctl disable --now certbot.timer

sudo tee /etc/cron.d/cyclesafe-certbot > /dev/null <<'CRON'
# Twice a day; certbot only renews when the certificate has less than 30 days left
17 3,15 * * * root certbot renew --quiet --pre-hook "docker compose -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.yml -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.prod.yml stop nginx" --post-hook "docker compose -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.yml -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.prod.yml start nginx"
CRON
```

Test it now. `--dry-run` uses Let's Encrypt's staging server and runs both hooks, so the site
goes down for a few seconds:
```bash
sudo certbot renew --dry-run \
  --pre-hook "docker compose -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.yml -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.prod.yml stop nginx" \
  --post-hook "docker compose -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.yml -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.prod.yml start nginx"
```

**Optional, renewal without downtime:** port 80 already serves `/.well-known/acme-challenge/` from
`/var/www/certbot`. To switch, run `sudo certbot certonly --webroot -w /var/www/certbot -d cyclesafe.example.ie`
once while the site is running. Then replace the two hooks in the cron line with
`--deploy-hook "docker compose -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.yml -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.prod.yml exec nginx nginx -s reload"`.

## 9. Back up the database

`pg_dump -Fc` writes a compressed backup that `pg_restore` can read, including the PostGIS geometry.

One-off backup:
```bash
mkdir -p ~/backups
cd ~/Dublin-Cycle-safety-planner
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T db \
  sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > ~/backups/cyclesafe-$(date +%F).dump
ls -lh ~/backups
```

Daily at 02:30, keeping 14 days (`%` must be written `\%` in cron):
```bash
sudo tee /etc/cron.d/cyclesafe-backup > /dev/null <<'CRON'
30 2 * * * azureuser docker compose -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.yml -f /home/azureuser/Dublin-Cycle-safety-planner/docker-compose.prod.yml exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > /home/azureuser/backups/cyclesafe-$(date +\%F).dump && find /home/azureuser/backups -name '*.dump' -mtime +14 -delete
CRON
```

A backup on the same VM is lost with the VM, so copy backups off it now and then. From your own computer:
```bash
scp azureuser@cyclesafe.example.ie:backups/cyclesafe-*.dump .
```

Restore (replaces the current data):
```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T db \
  sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists' < ~/backups/cyclesafe-2026-12-01.dump
```

## 10. Deploy updates

After pushing changes to GitHub, run on the VM:
```bash
~/Dublin-Cycle-safety-planner/scripts/deploy.sh
```
It runs `git pull`, rebuilds, restarts with both compose files and shows the last 20 web log lines.
If you changed `static/js/sw.js` or the files it caches, bump `CACHE_VERSION` first so browsers
pick up the new version.

## 11. pgAdmin through an SSH tunnel

pgAdmin only listens on `127.0.0.1:5050` on the VM, so it can't be reached from the internet. To
use it, forward the port over SSH from your own computer:

```bash
ssh -N -L 5050:127.0.0.1:5050 azureuser@cyclesafe.example.ie
```

While that runs, open http://localhost:5050 in your browser and log in with
`PGADMIN_DEFAULT_EMAIL` / `PGADMIN_DEFAULT_PASSWORD`. Register a server with host `db`, port
`5432` and the `POSTGRES_*` values from the VM's `.env`. Press Ctrl+C to close the tunnel.

## Troubleshooting

| Symptom | Check |
|---|---|
| `Set DOMAIN in .env` when running compose | `DOMAIN=` is missing from `.env` |
| Nginx keeps restarting | `docker compose -f docker-compose.yml -f docker-compose.prod.yml logs nginx`. Usually the certificate path doesn't match `DOMAIN`. |
| certbot: "Could not bind to port 80" | Something is using port 80. Stop Nginx first, or use the webroot method. |
| 400 Bad Request | `DJANGO_ALLOWED_HOSTS` doesn't match the domain you typed |
| 403 CSRF failure on login | `DJANGO_HTTPS=True` set, and `DJANGO_CSRF_TRUSTED_ORIGINS` has `https://` and the right domain |
| Redirect loop | Something in front of Nginx (e.g. a load balancer) terminates HTTPS. This setup expects Nginx to do it. |
