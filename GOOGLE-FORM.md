# Take order requests with a Google Form

Customers fill in a Google Form. Each answer waits in the app under **Orders > Requests**, and nothing is added to your orders until you approve it.

1. A customer sends the form. The request appears under **Requests**, and the customer gets an email saying it arrived.
2. You open it with **Review and approve**. The order form opens with their name, phone, email, date and pickup or delivery filled in. What they typed for their items is in the **Note**.
3. Add the items, set the prices, and check the details. Then press **Approve and add order**. The order goes under **Orders > New**, and the customer gets an email with the items, total and date.
4. Or press **Reject**, with a reason if you like, and the customer gets an email saying the order can't be taken.

It is free. The emails are sent from your own Gmail, by a small script in your Google account. A personal Gmail account can send about 100 emails a day, and any extra go out the next day. Customers can reply to those emails, and the replies arrive in your Gmail.

This only works on the website version of the app (see [DEPLOY.md](DEPLOY.md)), because Google has to be able to reach it.

## 1. Make a key

Make up a key of at least 32 random letters and numbers, or run `openssl rand -hex 24` in Terminal to get one. You paste the same key in Vercel and in Google.

Treat it like a password. Anyone who has it can send requests to your app, but they can't see or change your orders.

## 2. Add it in Vercel

In your Vercel project, open **Settings > Environment Variables** and add `FORMS_SECRET` for **Production**, with the key as its value. Then **redeploy**.

In the app, **Settings > Google order form** now says **Connected**, and **Orders** has a **Requests** tab.

## 3. Make the form

1. Go to [script.google.com](https://script.google.com), signed in with the Google account the emails should come from, and choose **New project**. Name it *3DHatch order form*.
2. Delete what is in the editor and paste in everything from [google-form/Code.gs](google-form/Code.gs). If your app has another address, change `SITE` at the top. Click **Save**.
3. Click **Project Settings** (the gear), and under **Script Properties** choose **Add script property**. Enter `FORMS_SECRET` as the property and your key as the value, then **Save script properties**.
4. Go back to **Editor**, choose `setUp` in the list next to **Debug**, and click **Run**.
5. Google asks for permission. Choose your account. Because you wrote the script yourself, Google shows a warning: click **Advanced**, then **Go to 3DHatch order form (unsafe)**, then **Allow**. The script can then make the form, read its answers, send them to your app and send emails as you.
6. The log at the bottom shows two links: the form to share with customers, and one to edit it. The form is also in your Google Drive.

## 4. Test it

Open the customer link, fill it in with your own email, and send it. Within a minute it should be under **Orders > Requests**, and the "we got your order request" email in your inbox. Approve it, and the confirmation email arrives within 5 minutes.

If nothing arrives, open the script, click **Executions** on the left, and look at the latest run of `sync`. A failed run says why. For example, *Wrong key* means the key in Script Properties and the one in Vercel are not the same.

## Change the form

You can change the form's title, description, help texts and choices, and add questions, in Google Forms. The app gets only the questions listed in `QUESTIONS` at the top of the script. If you rename one of those, rename it in the script too, or that answer will be missing.

The **What would you like to order?** answer is kept as the customer typed it, in the order's note. The app doesn't match it to your Inventory. You choose the items when you approve.

## Good to know

- The script sends the answers from the last 3 days again every 5 minutes, in case your app could not be reached. The app keeps one of each, so nothing is added twice.
- A request you approve or reject cannot be undone. To undo an approval, cancel the order.
- The app keeps up to 300 requests waiting. After that it refuses new ones until you approve or reject some.
- Backups include the requests.
- To stop taking requests, close the form in Google Forms (**Responses > Accepting responses**). To disconnect it fully, delete `FORMS_SECRET` in Vercel, redeploy, and delete the script's triggers (**Triggers**, the clock icon).
