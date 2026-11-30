# Hookfire Dashboard

React 19 + TypeScript + Vite single-page application for monitoring Hookfire deliveries, BullMQ queue counts, Dead Letter Queue retries, endpoint registrations, and live demo scenarios.

For full architecture, deployment procedures, and engineering checklists, see [README.md](../README.md), [ARCHITECTURE.md](../ARCHITECTURE.md), [DEPLOYMENT.md](../DEPLOYMENT.md), and [PROJECT_CHECKLIST.md](../PROJECT_CHECKLIST.md).

## Scripts

Run commands from the `dashboard/` directory:

```bash
npm install
npm run dev       # Start Vite development server on port 5173
npm run build     # Type-check and build production bundle to dist/
npm run lint      # Run ESLint across TypeScript/React sources
npm run preview   # Preview production build locally
```

## Environment & Routing

- Local development (`dashboard/.env`): Set `VITE_API_URL="http://localhost:3000"` (see `dashboard/.env.example`) so `src/api/client.ts` targets the local Express API directly.
- Vercel production (`vercel.ts`): Leave `VITE_API_URL` unset and set `API_ORIGIN` in Vercel so `vercel.ts` proxies API paths same-origin (see [DEPLOYMENT.md](../DEPLOYMENT.md#7-deploy-the-frontend-on-vercel)).
