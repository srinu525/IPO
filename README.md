# IPO Dashboard

A mobile-friendly IPO dashboard with listing data, GMP, subscription details, and exchange allotment links.

## Run locally

Requires Node.js 20 or newer.

```sh
npm install
npm start
```

Open `http://localhost:3000`.

## Deploy to Vercel

The Express app is detected from `server.js`; static assets are in `public/`. No build command or output directory is needed.

```sh
vercel --prod
```

IPO data is fetched at request time from InvestorGain.
