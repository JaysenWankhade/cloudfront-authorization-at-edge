// SPDX-License-Identifier: MIT-0

/**
 * Adds the host name of the request as domain to the settings of the cookies with JWTs, as versions before 2.1.0 did
 * (see cookieDomainFromHost in shared.ts). Settings that include a domain of their own are left as is. So are those of
 * the nonce cookies: check-auth sets these, always without a domain.
 */
export function withCookieDomain<T extends { [cookieType: string]: string }>(
  cookieSettings: T,
  domainName: string
): T {
  return Object.fromEntries(
    Object.entries(cookieSettings).map(([cookieType, setting]) => [
      cookieType,
      cookieType === "nonce" || /;\s*domain\s*=/i.test(`;${setting}`)
        ? setting
        : `${setting}; Domain=.${domainName}`,
    ])
  ) as T;
}
