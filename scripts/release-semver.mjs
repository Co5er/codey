const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

const MAX_VERSION_LENGTH = 128;

export function validateReleaseVersion(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_VERSION_LENGTH) {
    throw new Error(`版本必须为不带 v 前缀的合法 SemVer：${String(raw)}`);
  }
  const match = raw.match(SEMVER_PATTERN);
  if (!match) {
    throw new Error(`版本必须为不带 v 前缀的合法 SemVer：${raw}`);
  }
  for (const part of [match[1], match[2], match[3]]) {
    const num = Number(part);
    if (!Number.isSafeInteger(num) || String(num) !== part) {
      throw new Error(`版本数字超出安全 SemVer 范围：${raw}`);
    }
  }
  return raw;
}

export function releaseIdentity(raw) {
  const version = validateReleaseVersion(raw);
  const prerelease = version.includes("-");
  return { version, tag: `v${version}`, prerelease };
}

export function resolveReleaseVersion(raw, channel = "stable") {
  const identity = releaseIdentity(raw);
  if (channel === "experimental" && !identity.prerelease) {
    throw new Error(`预发布版本必须包含 prerelease 标识：${identity.version}`);
  }
  return identity;
}
