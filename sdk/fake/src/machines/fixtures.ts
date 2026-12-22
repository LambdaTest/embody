export interface FixtureNode {
  role: string;
  text: string;
  desc: string;
  id: string;
  bounds: [number, number, number, number];
  clickable: boolean;
  editable: boolean;
}

export const loginScreen: FixtureNode[] = [
  { role: 'TextView', text: 'Welcome back', desc: '', id: 'com.example:id/title', bounds: [80, 300, 1000, 420], clickable: false, editable: false },
  { role: 'EditText', text: 'Email', desc: '', id: 'com.example:id/email', bounds: [80, 600, 1000, 760], clickable: true, editable: true },
  { role: 'EditText', text: 'Password', desc: '', id: 'com.example:id/password', bounds: [80, 800, 1000, 960], clickable: true, editable: true },
  { role: 'Button', text: 'Sign in', desc: '', id: 'com.example:id/sign_in', bounds: [80, 1100, 1000, 1260], clickable: true, editable: false },
];

export const homeScreen: FixtureNode[] = [
  { role: 'TextView', text: 'Inbox', desc: '', id: 'com.example:id/title', bounds: [80, 300, 1000, 420], clickable: false, editable: false },
  { role: 'Button', text: 'Compose', desc: '', id: 'com.example:id/compose', bounds: [700, 2000, 1000, 2160], clickable: true, editable: false },
];

export function refLine(node: FixtureNode, index: number): string {
  let line = `@e${index + 1} ${node.role}`;
  if (node.text || node.desc) line += ` "${node.text || node.desc}"`;
  const shortId = node.id.split('/').pop();
  if (shortId) line += ` #${shortId}`;
  return line;
}
