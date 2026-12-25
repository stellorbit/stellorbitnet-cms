// サイドバーのプロフィールの検証と保存形式（公開版・ローカル版で共通）

export const PROFILE_PATH = 'src/content/profile.json';
const MAX_NAME_LENGTH = 50;
const MAX_TEXT_LENGTH = 300;

export function parseProfile(text) {
  const data = text ? JSON.parse(text.replace(/^\uFEFF/, '')) : null;
  return {
    name: typeof data?.name === 'string' ? data.name : '',
    text: typeof data?.text === 'string' ? data.text : '',
  };
}

export function validateProfile(input) {
  if (typeof input?.name !== 'string' || typeof input?.text !== 'string') return { error: 'プロフィールの指定形式が不正です' };
  const name = input.name.trim();
  const text = input.text.replace(/\r\n?/g, '\n').trim();
  if (!name) return { error: '名前を入力してください' };
  if (name.length > MAX_NAME_LENGTH || /[\u0000-\u001f]/.test(name)) return { error: `名前は改行なしの${MAX_NAME_LENGTH}文字までです` };
  if (text.length > MAX_TEXT_LENGTH) return { error: `紹介文は${MAX_TEXT_LENGTH}文字までです` };
  return { profile: { name, text } };
}

export function serializeProfile(profile) {
  return `${JSON.stringify(profile, null, 2)}\n`;
}
