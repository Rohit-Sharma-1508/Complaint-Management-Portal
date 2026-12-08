# Complaint Management Portal
Run: `npm install && npm start`, then open http://localhost:3000
Demo staff logins (password `password123`): admin@city.gov, officer1@city.gov (Water) ... officer5@city.gov
Set `JWT_SECRET` in your environment before real use.
Test inbound channels: curl -X POST localhost:3000/api/inbound/sms -H "Content-Type: application/json" -d '{"text":"Water leak near market, urgent!","from":"+911234567890"}'
Notifications are saved to the `notifications` table and printed to the console (swap in nodemailer/Twilio in `notify()`).

## Payments, email and SMS
1. Copy `.env.example` to `.env` and fill in the values (needs Node 20.12+). Anything left blank is simply switched off.
2. Stripe: use test keys. Forward webhooks locally with `stripe listen --forward-to localhost:3000/api/stripe/webhook` and paste the `whsec_` secret into `.env`. Test card: 4242 4242 4242 4242.
3. Priority fee: citizen clicks "Pay for priority handling" on the tracking page. After payment the deadline shrinks and priority becomes High.
4. Fines: staff click "Fine" on a complaint, and the citizen gets the payment link by email/SMS and on the tracking page.
5. Refund: when staff resolve a complaint and confirm "in the citizen's favor", paid priority fees are refunded automatically.
6. Citizens can register on the Sign in tab and see their complaints. SMS goes to contacts that start with +.
