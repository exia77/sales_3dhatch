# Put 3DHatch on Vercel

Vercel does not keep files, so the online app stores its records in a Turso database instead of the `data` folder. The online app and the one on your computer are separate and do not share records.

## Before you start

- **Vercel plan:** Vercel's terms allow its free Hobby plan for "personal or non-commercial use" only. For a business, choose a paid plan.
- **GitHub:** the latest version of the app must be in your GitHub repository.

## 1. Create the database

1. Sign up at [turso.tech](https://turso.tech) and create a database. Choose **Tokyo**, because the app is set to run there too.
2. Copy its **URL** (it starts with `libsql://`) and create an **auth token** that can read and write.

Treat the token like a password. Do not put it in the code, in GitHub or in a chat.

## 2. Create the Vercel project

1. In Vercel, choose **Add New > Project** and import your GitHub repository.
2. Before you deploy, add these under **Environment Variables**, for **Production** only:

| Name | Value |
|---|---|
| `TURSO_DATABASE_URL` | The database URL |
| `TURSO_AUTH_TOKEN` | The auth token |
| `SETUP_CODE` | A random code of at least 16 characters that you make up. It stops strangers from creating your login first |
| `PUBLIC_URL` | Only if you use your own domain, such as `https://shop.example.com` |
| `SHOP_TIMEZONE` | Only if you are not in the Philippines, such as `Asia/Singapore` |

3. Deploy.

To add orders from Facebook Messenger chats with #order, three more settings are added later. See [MESSENGER.md](MESSENGER.md). To take order requests with a Google Form, one more is added later. See [GOOGLE-FORM.md](GOOGLE-FORM.md).

## 3. Create your login

1. Open the website right away. Use its main address, because preview addresses are refused.
2. Enter your setup code, then choose a username and a password you use nowhere else.
3. Scan the QR code with an authenticator app and save the recovery codes.
4. In Vercel, delete `SETUP_CODE` and redeploy. It is not needed again unless you reset the login.

## Keep it safe

- Turn on two-step sign-in for your **GitHub, Vercel and Turso** accounts too. Anyone who gets into those can reach your records.
- Download a backup from **Settings** every week. Check how far back your Turso plan can restore.
- When GitHub warns you about an outdated package, update it.

## Move records from your computer to the website

Do this before you create the website's login. Download a backup in the app on your computer, then create the database from it with the [Turso command line](https://docs.turso.tech/cli/db/create): `turso db create 3dhatch --from-file ./3dhatch-backup.db`. The same command restores an online backup.

## Forgot your login

Add a new `SETUP_CODE` in Vercel and redeploy. Then, in a terminal in the app's folder on your computer:

```
npm install
read -rs "TURSO_AUTH_TOKEN?Token: " && export TURSO_AUTH_TOKEN
TURSO_DATABASE_URL=libsql://your-database npm run reset-login
```

Paste the token when asked; it will not be shown. Then open the website and create a new login straight away. Your items and sales are kept.

## If something is wrong

- **"The app is not set up correctly yet"**: open the project's **Logs** in Vercel. The message there says which setting is missing.
- **"Wrong address for this app"**: use the main website address, or set `PUBLIC_URL` if you added your own domain.
