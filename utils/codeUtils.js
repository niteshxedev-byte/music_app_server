const crypto = require('crypto');

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 6;

/**
 * Generate a 6-character human-friendly room code
 * @returns {string}
 */
function generateCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    const idx = crypto.randomInt(0, ALPHABET.length);
    code += ALPHABET[idx];
  }
  return code;
}

/**
 * Normalize user-entered party code (removes dashes/spaces, transforms common lookalike chars)
 * @param {string} input 
 * @returns {string}
 */
function normaliseCode(input) {
  if (!input) return '';
  return input
    .toUpperCase()
    .trim()
    .replace(/\s|-/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');
}

/**
 * Generate a secure 48-char hex secret token for party members
 * @returns {string}
 */
function generateToken() {
  return crypto.randomBytes(24).toString('hex');
}

module.exports = {
  ALPHABET,
  CODE_LENGTH,
  generateCode,
  normaliseCode,
  generateToken,
};
