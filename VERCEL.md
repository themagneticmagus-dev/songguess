# Deploying SongGuess to Vercel

SongGuess is a full-stack multiplayer music guessing game using Express, WebSockets, and Vite + React.

## Deployment Notes for Vercel

1. **Static Frontend + Serverless API**: Vercel hosts the compiled React frontend from `dist/` and routes `/api/*` requests to the Node.js serverless handler in `api/index.ts`.
2. **WebSockets Note**: Vercel Serverless Functions do not maintain long-lived TCP WebSocket connections (`ws://`). For full real-time multiplayer WebSocket support, deploy this repository to a persistent container host such as **Render**, **Fly.io**, **Railway**, or **Google Cloud Run**.

## Quick Deploy Steps

1. Push your repository to GitHub.
2. Import the repository in Vercel.
3. (Optional) Set environment variables (such as `YOUTUBE_API_KEY`) in Vercel Project Settings -> Environment Variables.
4. Deploy!
