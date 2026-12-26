/**
 * Someone without a display name gets the email as the name. Then the email
 * line under it would say the same thing twice, so the menus leave it out.
 */
export function showsEmailLine(user: { name: string; email: string }): boolean {
  const email = user.email.trim().toLowerCase();
  return email !== '' && email !== user.name.trim().toLowerCase();
}
