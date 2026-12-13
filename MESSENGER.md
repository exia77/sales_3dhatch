# Add orders from Facebook Messenger chats

You keep chatting with customers on your Facebook Page as usual. When you have agreed an order, type it in that chat, starting with **#order**:

```
#order Ana Reyes, 0917 123 4567, pickup, due Dec 20, dp 200
2 Articulated Dragon Blue
1 custom Name keychain ANA 80
```

The app adds the order under **Orders > New**, and posts the order list in the chat:

```
Order #0012 for Ana Reyes
2 × Articulated Dragon (Blue): ₱500.00
1 × Name keychain ANA: ₱80.00
Total: ₱580.00
Paid: ₱200.00, ₱380.00 left to pay
Needed by: Sun, Dec 20
pickup
```

It is free: the app reads the order itself, with no AI. Nothing answers customers by itself, and only a message sent from your Page counts. A customer typing #order does nothing.

This only works on the website version of the app (see [DEPLOY.md](DEPLOY.md)), because Facebook has to be able to reach it.

## How to type an order

**First line**: `#order`, then the details, separated by commas, in any order. All of them are optional.

| Detail | Examples |
|---|---|
| Customer's name | `Ana Reyes` (the first detail that is not one of the others) |
| Phone | `0917 123 4567` |
| Pickup or delivery | `pickup`, `meetup at SM North`, `Lalamove to 12 Rizal St`, `J&T`, `LBC`, `COD` |
| Due date | `due Dec 20`, `due 12/20`, `due Friday`, `due tomorrow` |
| Order date, if not today | `ordered Dec 10`, `ordered yesterday`, `ordered 12/10` |
| Deposit paid | `dp 200`, `paid 500`, `deposit 200` |
| Anything else | goes in the order's note, like `gift wrap` |

**Then one item per line**: the quantity, then the item's name and colour as in your inventory. Capital letters, word order and plurals don't matter.

- `2 Articulated Dragon Blue`, `2x articulated dragons blue` and `blue articulated dragon x2` are all the same.
- An item that only comes in one colour doesn't need the colour.
- An inventory item gets its price from Inventory, with its bulk price when the order has enough pieces of it (all colors together).
- A different price agreed for an inventory item: `2 Articulated Dragon Blue ₱200`.
- Anything not in your inventory is **added to your inventory**, under the category *From Messenger*. A common colour in the line becomes its colour: `2 white samoyed dog` adds *Samoyed Dog*, colour *White*. Next time, the same words find that item.
  - Put its price at the end if you know it: `2 pcs fox 120`.
  - Without a price, it shows **Price to set** in Inventory and on the order. Set the price in **Inventory > Edit**, and open orders that have it get that price too. An order can't be completed while the amount paid is more than its total.
  - Check the reply's **Added to Inventory** line: an inventory item with a typo is added as a new item too. Remove it in Inventory if so.
- A one-off that should not go into your inventory, like a name keychain: start the line with `custom`, as in `1 custom Name keychain ANA 80`. Without a price, set it with **Edit** on the order.

On a phone, you can put everything on one line with `;` between the parts: `#order Ana, pickup; 2 dragon blue; 1 egg planter`.

**If something can't be read**, nothing is added, and the reply says which line to fix: for example, a dragon with no colour when it comes in several. Send the corrected order again.

**The customer sees your #order message and the reply**, because everything in a Messenger chat is visible to both sides. Typing just `#order` shows the format.

## What you need

- A **Facebook Page** for your shop. A personal profile will not work.
- About an hour to set up the Meta developer app. Facebook's screens change often, so the names below may differ slightly.

## 1. Create the Meta app

1. Go to [developers.facebook.com](https://developers.facebook.com), sign in with the Facebook account that manages your Page, and choose **My Apps > Create App**.
2. At **Add use cases**, tick only **Engage with customers on Messenger from Meta**. If it is not in the list, scroll down or pick a category on the left (such as Business messaging). Connect your business portfolio if asked.
3. When the app is made, open **Dashboard**, and choose **Customize** on the Messenger use case. Under **Messenger API Setup > Generate access tokens**, click **Connect**, choose your Page, then **Continue**, **Save** and **Got it**. Generate the **Page access token** there and copy it.
4. Under **App settings > Basic**, show and copy the **App secret**.
5. Make up a **verify token**. It is not found anywhere: you invent it, like a password. Use at least 16 random letters and numbers, or run `openssl rand -hex 24` in Terminal to get one. Keep it in your notes, because you paste the same text in Vercel (step 2) and in Meta (step 3).

## 2. Add the settings in Vercel

In your Vercel project, open **Settings > Environment Variables** and add these for **Production**:

| Name | Value |
|---|---|
| `MESSENGER_PAGE_TOKEN` | The Page access token |
| `MESSENGER_APP_SECRET` | The App secret |
| `MESSENGER_VERIFY_TOKEN` | The verify token you made up |

Then **redeploy**. In the app, **Settings > Facebook Messenger** now says **Connected**. If it says **Not set up**, one of the three is missing or misspelled; the Vercel logs say which.

Never paste these values in a chat, an email or GitHub. Anyone who has them can send messages as your Page.

## 3. Connect the webhook

Back in the Meta app, under **Messenger API Setup**:

1. In **Configure webhooks**, the **Callback URL**: `https://sales-3dhatch.vercel.app/messenger/webhook` (your own site's address, followed by `/messenger/webhook`).
2. **Verify token**: the one you made up. Click **Verify and save**.
3. In **Generate access tokens**, click **Add Subscriptions** next to your Page, tick **message_echoes**, and click **Confirm**. That is how the app sees the messages your Page sends, including #order.

## 4. Test it

From your own Facebook account, message your Page. Then, from the Page inbox, reply in that chat with an order such as `#order Test; 1 egg planter`. The order should appear under **Orders**, and the order list in the chat.

## 5. Use it with real customers

While the Meta app is in development, Facebook only works with people who have a role on it (you, and anyone you add as a tester), so #order in other customers' chats may get no reply.

To use it in every chat, Meta needs to approve the app:

1. Complete **Business Verification** for your business portfolio.
2. In **App Review**, request **Advanced Access** for `pages_messaging` (and the other permissions it lists). Meta asks for a short screen recording of the feature in use.
3. Switch the app to **Live**.

This can take a few days.

## Optional: let Claude read the chat (paid)

If you add a Claude API key, typing `#order` with no items has Claude read the chat since the last #order and work out the order itself. Typed orders still work the same, and stay free.

- It costs about US$0.02 to US$0.05 (₱1 to ₱3) per use, paid in the [Claude Console](https://platform.claude.com). A Claude Pro subscription does not include this.
- Add `ANTHROPIC_API_KEY` in Vercel, redeploy, and also tick **messages** under **Add Subscriptions**, so the app can see what customers write.
- The app then keeps chats for 90 days (not in backups), and sends the part since the last #order to Anthropic, the company that makes Claude, when you use it.
- Set a monthly spend limit in the Claude Console. The app also allows Claude 100 times a day at most.

Without the key, the app keeps no customer messages at all.
