export const passwordHint = "Use at least 8 characters with an uppercase letter, a lowercase letter, a number, and a symbol.";
export function isStrongPassword(password: string) {
  return password.length >= 8 && /[A-Z]/.test(password) && /[a-z]/.test(password)
    && /[0-9]/.test(password) && /[!-\/:-@\[-`{-~]/.test(password);
}
