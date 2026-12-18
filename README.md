# 3DHatch Sales & Inventory

A small app for recording sales and tracking stock. It runs on your own computer and needs no internet connection.

## Start

Double-click `start.command`. Your browser opens at http://localhost:3333. Keep the Terminal window open while you use the app, and press Ctrl+C in it to stop.

Or, from a terminal: `npm start`

The first time, you create a username and password. After that the app asks you to sign in. Tick **Remember me** to stay signed in on that device for 30 days. Without it, you are signed out when the browser closes, or after 12 hours without use.

It needs [Node.js](https://nodejs.org) 22.13 or newer. There is nothing else to install to use it on your own computer.

## What each page does

- **Dashboard**: choose the period at the top, then a tab. Figures are compared with the period before.
  - **Overview**: today's sales, profit, low stock, best sellers and latest sales.
  - **Sales**: which items earn the most, plus sales by category, weekday, payment method and customer.
  - **Inventory**: how long each product will last at its current rate of sale, what is not selling, and where your stock value sits.
- **Orders**: jobs customers have asked for. Follow each one through New, Printing and Ready, with its due date, deposit and delivery details. **Complete** records the sale and updates stock.
  - **#order on Facebook Messenger**: type the order in a customer's chat on your Page, starting with #order, and it is added here. Free. See [MESSENGER.md](MESSENGER.md).
  - **From stock** takes the item out of stock when the order is completed. **Print to order** is for pieces you make for that order, so it needs no stock.
  - **Add custom item** is for one-off jobs that are not in your inventory.
  - A deposit counts in your sales only when the order is completed. To undo a completed order, void its sale.
  - **Requests**: orders customers send with your Google Form wait here until you approve or reject them. Approving opens the order with their details filled in and what they asked for in the note. You add the items, and the customer is emailed. See [GOOGLE-FORM.md](GOOGLE-FORM.md).
  - **New sale** (the button at the top of this page) is for walk-in customers who buy on the spot. Choose items, add a discount or customer, and complete the sale. Stock goes down automatically and a receipt can be printed. Bulk prices apply by themselves, and the sale shows how many more pieces reach the next one.
  - **Closed orders** lists completed and cancelled orders.
  - **Sales history** lists every sale, from New sale and from completed orders. Search it, reprint receipts, void a sale (this returns its stock) and export to CSV.
- **Inventory**: add and edit items. Use **Stock** to add new stock, record used or damaged items, or correct a count. Every change is kept in the stock history. Untick "I sell this item" for supplies such as filament. Give an item a **Color** (pick a common one or type your own, then fine-tune the shade) and it shows beside the item here, on New sale and when adding to an order. Sell the same print in several colors by adding each color as its own item, so each has its own stock.
  - **Bulk prices**: in **Edit**, add a lower price each for a number of pieces or more, like 5 or more for ₱139 each and 10 or more for ₱129 each. New sale, new order lines and #order use them by themselves. All colors of an item with the same name count together, so 3 red and 2 blue Santas get the price for 5. In an order you can still type a different price, and that line keeps it.
    The bulk prices on the price lists in the `discounts` folder are already added to the matching items (Katinko holders, Christmas Coffee Cups, Choco Mallows, Fluffy Tails, Gingerbread Clicker, Santa, Dragon Egg Clicker), once, when the app first starts with them. To change them later, use **Edit**. The lists are in `price-lists.js`.
- **Settings**: shop name, currency, payment methods, receipt message, Facebook Messenger, and backup.

Profit is the sale total minus the "Cost to make" saved on each item at the time of the sale. It does not include rent, electricity or other expenses, or supplies marked as used.

## Your data

Everything is in the `data` folder. The app also keeps a daily copy for the last 14 days in `data/backups`, but those are lost if the computer is. Use **Settings > Download backup** regularly. Backups do not include your login, so after restoring one you create a new login. To restore a backup, stop the app, delete everything in `data`, put the backup file there and rename it `3dhatch.db`.

## Forgot your password

In a terminal in this folder, run `npm run reset-login`, then open the app on this computer to create a new login. Your items and sales are kept.

You can change your password in **Settings**. That signs out every other device.

## Two-step sign-in

In **Settings**, you can make signing in also need a code from your phone. Save the recovery codes it gives you, because they let you in if you lose the phone.

## Put it on a website

See [DEPLOY.md](DEPLOY.md) for Vercel. Do not put the app online any other way without reading it first.

Once it is online, typing an order after #order in a chat on your Facebook Page adds it to the app. See [MESSENGER.md](MESSENGER.md). Customers can also send order requests with a Google Form. See [GOOGLE-FORM.md](GOOGLE-FORM.md).

## Use it from a phone on the same Wi-Fi

Run `HOST=0.0.0.0 npm start`, then open `http://<this computer's IP address>:3333` on the phone and sign in. Create your login on this computer first. The connection is not encrypted, so only do this on a network you trust, and never open the app to the internet this way.

## For developers

- `server.js`: web server and CSV/backup downloads
- `auth.js`: passwords, two-step codes, sessions and limits on wrong tries
- `db.js`: the database, either a file or Turso
- `messenger.js`: Facebook Messenger webhook for #order (and, with an API key, Claude reading the chat)
- `order-text.js`: reads an order typed after #order
- `api/index.js` and `vercel.json`: the app on Vercel
- `store.js`: database and all sales and stock rules
- `public/`: the interface
- `npm test`: runs the tests
- `PORT` and `DATA_DIR` environment variables change the port and data folder
