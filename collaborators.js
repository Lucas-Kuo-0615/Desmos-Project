// Collaborative Desmos team configuration.
// IMPORTANT: These PINs are visible to anyone who can inspect the website source.
// They are a convenience gate for a small trusted team, NOT secure authentication.
export const collaborators = [
  { name: 'Brad', pin: '0725' },
  { name: 'Lucas', pin: '0615' },
  { name: 'Ray', pin: '0519' }
];

export function findCollaboratorByPin(pin) {
  const normalized = String(pin ?? '').trim();
  return collaborators.find((person) => person.pin === normalized) || null;
}
