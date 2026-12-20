// Prints a new VAPID key pair for Web Push. Put the values in the environment's secret store:
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (mailto: or https: contact for the push services)
//   npx tsx scripts/vapid-keys.ts
import { generateVapidKeys } from '../src/modules/push/webpush.ts';
const k = generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${k.publicKey}\nVAPID_PRIVATE_KEY=${k.privateKey}`);
