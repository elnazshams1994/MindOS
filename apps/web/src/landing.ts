// Installed before the landing page existed: the home-screen icon still opens `/`, so send it on to the app.
if (matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone) location.replace('/app');
export {};
