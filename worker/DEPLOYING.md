# Deploying Marginalia's Worker with an API token

Everything in this file runs from the `worker/` directory on your own machine.
It shows how to create a Cloudflare API token and drive the one-time setup with
it. **The token itself never goes in a file in this repo** — not this one, not
`.dev.vars`, not anywhere git can see it. Keep it in a shell variable or your
password manager; this file only ever shows the placeholder.

## 1. Create the token

1. Go to [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens)
2. **Create Token** → **Create Custom Token** (the "Edit Cloudflare Workers"
   template is a good start, but it lacks D1)
3. Permissions:
   - `Account` → `Workers Scripts` → **Edit** (deploy the Worker)
   - `Account` → `Workers KV Storage` → Edit *(only if you add KV later)*
   - `Account` → `D1` → **Edit** (run the migration)
   - `Account` → `Workers R2 Storage` → **Edit** (only if you need to create buckets; the app's R2 credentials are separate)
   - `Zone` → `Workers Routes` → **Edit** (bind `api.books.daffagra.my.id`)
4. Account Resources: include → the account that owns `marginalia-v3`
5. Create, **copy the token now** — it is shown exactly once.

## 2. Use it without storing it

Wrangler reads the token from the environment, so set it per-session:

```bash
export CLOUDFLARE_API_TOKEN='<your-token>'   # placeholder — paste the real one here, in the shell only
export CLOUDFLARE_ACCOUNT_ID='<account-id>'  # dash.cloudflare.com → any domain → Account ID (right rail)
```

Check it works:

```bash
npx wrangler whoami    # should name your account, not "You are not authenticated"
```

(If you would rather not deal with tokens at all, `npx wrangler login` opens a
browser and does the same job interactively. The token route is what you want
for CI or scripted deploys.)

## 3. One-time setup

```bash
# 3a. Schema migration for Google sign-in (idempotent; safe to re-run)
npx wrangler d1 execute marginalia-v3 --remote --file=src/migrations/005-accounts.sql

# 3b. Secrets (each one prompts for the value; never a command-line flag —
#     flags end up in shell history)
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put R2_ACCOUNT_ID
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
npx wrangler secret put JOURNAL_PEPPER        # optional but recommended

# 3c. Deploy
npx wrangler deploy
```

## 4. Verify

```bash
# The legacy key path answers 401 (not 404/500): the Worker is live and old
# devices still work.
curl -s -X POST https://api.books.daffagra.my.id/api/hello -H 'Content-Type: application/json' -d '{}'

# Sign-in is wired: an authorizeUrl means yes; 503 means the Google secrets
# are not set yet.
curl -s -X POST https://api.books.daffagra.my.id/api/auth/start \
  -H 'Content-Type: application/json' \
  -H 'Origin: https://books.daffagra.my.id' \
  -d '{"redirectUri":"https://books.daffagra.my.id/"}'
```

## 5. Rotate or revoke

The token lives at [dash.cloudflare.com/profile/api-tokens](https://dash.cloudflare.com/profile/api-tokens):
**Roll** replaces it (update the shell variable), **Delete** kills it. A token
that can deploy the Worker is worth treating like a password.
