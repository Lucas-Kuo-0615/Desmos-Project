// Collaborative Desmos team configuration.
// IMPORTANT: These PINs are visible to anyone who can inspect the website source.
// They are a convenience gate for a small trusted team, NOT secure authentication.
export const collaborators = [
  { name: 'Brad', pin: '1' },
  { name: 'Lucas', pin: '2' },
  { name: 'Ray', pin: '3' }
];

export function findCollaboratorByPin(pin) {
  const normalized = String(pin ?? '').trim();
  return collaborators.find((person) => person.pin === normalized) || null;
}
