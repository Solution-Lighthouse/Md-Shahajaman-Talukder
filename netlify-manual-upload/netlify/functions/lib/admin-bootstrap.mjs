/* Emergency zero-config bootstrap for production.
 *
 * This file is bundled INTO the Netlify Function (it is not a static asset).
 * It contains only a bcrypt cost-12 hash and randomly generated runtime
 * secrets — never a plaintext password. It is used ONLY when the matching
 * environment variables are absent. Setting the variables in Netlify always
 * overrides these values, so credentials can be rotated without a code change.
 */
export const adminBootstrap = Object.freeze({
  username: 'shahajaman0.2',
  passwordHash: '$2a$12$133XQRdVdzFW8UpFZrnQBuFYdpVDXq45v7Ru3chpBHHgw7QtZhPhO',
  sessionSecret: 'nybrESkk-ud5hEYcUqgKilgmyDIS6mUSTx1AS6bk6XzLDEtIs7yzGMXHf8V49FSM',
  diaryKey: '6/1Ibu7VuoYwfKYJZWLVn1aGpkpbrDQD798XMbpWPoQ=',
});
