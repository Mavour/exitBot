module.exports = {
  apps: [
    {
      name: "dlmm-exit-agent",
      script: "dist/index.js",
      watch: false,
      restart_delay: 5000,
      max_restarts: 10,
      autorestart: true,
      cron_restart: "0 0 * * *",
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
