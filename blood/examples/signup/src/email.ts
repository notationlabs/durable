export async function sendEmail({ to, subject }: { to: string; subject: string }) {
  console.log(`Sending "${subject}" to ${to}`);
}
