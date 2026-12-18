// 3DHatch order form. Runs in your own Google account at script.google.com. See GOOGLE-FORM.md.
//
// setUp() makes the form and starts the script. After that, each answer is sent to the app as a request, where you
// approve or reject it under Orders > Requests. The script also emails customers from your Gmail: when their
// request arrives, and again when you approve or reject it.

// The address of your app, without a / at the end.
const SITE = 'https://sales-3dhatch.vercel.app';

// The questions, as the form shows them. If you rename a question in the form, rename it here too.
const QUESTIONS = {
  customer: 'Your name',
  phone: 'Mobile number',
  email: 'Email address',
  items: 'What would you like to order?',
  delivery: 'Pickup or delivery',
  due: 'When do you need it?',
  note: 'Anything else we should know?',
};

// Answers from the last few days are sent again each time, in case the app could not be reached. It keeps one of each.
const RESEND_DAYS = 3;

function setUp() {
  secret(); // stop now if the key is missing
  const form = FormApp.create('3DHatch order request')
    .setDescription('Tell us what you would like. We will check your order and email you once it is confirmed.')
    .setConfirmationMessage('Thank you! We got your order request. We will email you once it is confirmed.');
  form.addTextItem().setTitle(QUESTIONS.customer).setRequired(true);
  form.addTextItem().setTitle(QUESTIONS.phone).setRequired(true)
    .setValidation(FormApp.createTextValidation().requireTextMatchesPattern('^\\+?[0-9 ()-]{7,20}$')
      .setHelpText('Enter a mobile number, like 0917 123 4567.').build());
  form.addTextItem().setTitle(QUESTIONS.email).setRequired(true)
    .setHelpText('We email you when your order is confirmed.')
    .setValidation(FormApp.createTextValidation().requireTextIsEmail().setHelpText('Enter an email address.').build());
  form.addParagraphTextItem().setTitle(QUESTIONS.items).setRequired(true)
    .setHelpText('One item per line: how many, then the item and color. For example:\n2 Articulated Dragon, blue\n1 Santa, red');
  form.addMultipleChoiceItem().setTitle(QUESTIONS.delivery).setRequired(true)
    .setChoiceValues(['Pickup', 'Meetup', 'Lalamove', 'J&T', 'LBC']).showOtherOption(true);
  form.addDateItem().setTitle(QUESTIONS.due);
  form.addParagraphTextItem().setTitle(QUESTIONS.note);

  PropertiesService.getScriptProperties().setProperty('FORM_ID', form.getId());
  for (const t of ScriptApp.getProjectTriggers()) ScriptApp.deleteTrigger(t);
  ScriptApp.newTrigger('sync').forForm(form).onFormSubmit().create();
  ScriptApp.newTrigger('sync').timeBased().everyMinutes(5).create();
  console.log(`Form made. Share this link with customers: ${form.getPublishedUrl()}`);
  console.log(`Edit it here: ${form.getEditUrl()}`);
}

// Sends new answers to the app, then emails customers. Runs when the form is sent, and every 5 minutes.
function sync() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) return; // another run is doing it
  try {
    sendAnswers();
    sendEmails();
  } finally {
    lock.releaseLock();
  }
}

function sendAnswers() {
  const id = PropertiesService.getScriptProperties().getProperty('FORM_ID');
  if (!id) throw new Error('Run setUp first.');
  const since = new Date(Date.now() - RESEND_DAYS * 24 * 60 * 60 * 1000);
  const answers = FormApp.openById(id).getResponses(since).map(answer);
  for (let i = 0; i < answers.length; i += 50) {
    const result = call('post', '/forms/requests', { responses: answers.slice(i, i + 50) });
    for (const s of result.skipped) console.warn(`Answer ${s.ref} was not sent: ${s.problem}`);
  }
}

// One answer, by question.
function answer(response) {
  const byTitle = {};
  for (const r of response.getItemResponses()) byTitle[r.getItem().getTitle().trim()] = r.getResponse();
  const get = (key) => {
    const value = byTitle[QUESTIONS[key]];
    return Array.isArray(value) ? value.join(', ') : String(value ?? '');
  };
  return {
    id: response.getId(),
    submitted: response.getTimestamp().toISOString(),
    customer: get('customer'),
    phone: get('phone'),
    email: get('email') || response.getRespondentEmail(),
    items: get('items'),
    delivery: get('delivery'),
    due: get('due'),
    note: get('note'),
  };
}

function sendEmails() {
  const { shopName, messages } = call('get', '/forms/mail');
  const sent = [];
  for (const m of messages) {
    if (MailApp.getRemainingDailyQuota() < 1) break; // Gmail's daily limit. The rest go tomorrow.
    MailApp.sendEmail({ to: m.to, subject: m.subject, body: m.body, name: shopName });
    sent.push({ id: m.id, kind: m.kind });
  }
  if (sent.length) call('post', '/forms/mail/sent', { sent });
}

function secret() {
  const key = PropertiesService.getScriptProperties().getProperty('FORMS_SECRET');
  if (!key) throw new Error('Add FORMS_SECRET under Project Settings > Script Properties. See GOOGLE-FORM.md.');
  return key;
}

function call(method, path, body) {
  const res = UrlFetchApp.fetch(SITE + path, {
    method,
    headers: { Authorization: `Bearer ${secret()}` },
    ...(body && { contentType: 'application/json', payload: JSON.stringify(body) }),
    muteHttpExceptions: true,
  });
  let data = {};
  try { data = JSON.parse(res.getContentText()); } catch (e) { /* not JSON */ }
  if (res.getResponseCode() >= 300) throw new Error(`The app said: ${data.error || res.getResponseCode()}`);
  return data;
}
