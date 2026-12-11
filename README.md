# 3DHatch Sales & Inventory

A small app for recording sales and tracking stock. It runs on your own computer and needs no internet connection.

## Start

Double-click `start.command`. Your browser opens at http://localhost:3333. Keep the Terminal window open while you use the app, and press Ctrl+C in it to stop.

Or, from a terminal: `npm start`

The first time, you create a username and password. After that the app asks you to sign in. Tick **Remember me** to stay signed in on that device for 30 days. Without it, you are signed out when the browser closes, or after 12 hours without use.

It needs [Node.js](https://nodejs.org) 22.13 or newer. There is nothing else to install.

## What each page does

- **Dashboard**: choose the period at the top, then a tab. Figures are compared with the period before.
  - **Overview**: today's sales, profit, low stock, best sellers and latest sales.
  - **Sales**: which items earn the most, plus sales by category, weekday, payment method and customer.
  - **Inventory**: how long each product will last at its current rate of sale, what is not selling, and where your stock value sits.
- **New sale**: choose items, add a discount or customer, and complete the sale. Stock goes down automatically and a receipt can be printed.
- **Inventory**: add and edit items. Use **Stock** to add new stock, record used or damaged items, or correct a count. Every change is kept in the stock history. Untick "I sell this item" for supplies such as filament.
- **Sales**: search past sales, reprint receipts, void a sale (this returns its stock) and export to CSV.
- **Settings**: shop name, currency, payment methods, receipt message and backup.

Profit is the sale total minus the "Cost to make" saved on each item at the time of the sale. It does not include rent, electricity or other expenses, or supplies marked as used.

## Your data

Everything is in the `data` folder. Use **Settings > Download backup** regularly. To restore a backup, stop the app, delete everything in `data`, put the backup file there and rename it `3dhatch.db`.

## Forgot your password

In a terminal in this folder, run `npm run reset-login`, then open the app on this computer to create a new login. Your items and sales are kept.

You can change your password in **Settings**. That signs out every other device.

## Use it from a phone on the same Wi-Fi

Run `HOST=0.0.0.0 npm start`, then open `http://<this computer's IP address>:3333` on the phone and sign in. Create your login on this computer first. The connection is not encrypted, so only do this on a network you trust, and never open the app to the internet this way.

## For developers

- `server.js`: web server and CSV/backup downloads
- `auth.js`: passwords, sessions and "Remember me"
- `store.js`: database and all sales and stock rules
- `public/`: the interface
- `npm test`: runs the tests
- `PORT` and `DATA_DIR` environment variables change the port and data folder
