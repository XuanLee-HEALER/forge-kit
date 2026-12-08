// SHA-256 by token length keeps the excluded private names out of tracked fixtures.
const privateNameDigests = new Map([
  [4, ["f78ea752822b648940d5137187d3093feba05902b2fa1b7a099ff176c88810bb"]],
  [
    6,
    [
      "a457e8f04aa796dc50770f109d184aaa9b389b8429eda73d49bd7dfdb199aa9c",
      "3d47e9b32f552de7e76ebff825be59175be6690937188ca085f4223252240023",
      "da3a456ba70b340ad4038f5748ed4b17f832208abfec2d454ea1f9f4b6985ceb",
    ],
  ],
  [7, ["3d8f22b29d3abea553bb158516f00938359a9cf0d42545c92e089c799dced7d9"]],
  [16, ["76ab20791a0d9fe0da9ab24f3d23b7ebafd57c3708c6dd17727de94a191d2773"]],
]);

export function containsPrivateName(body: string) {
  for (const [word] of body.toLowerCase().matchAll(/[a-z-]+/g)) {
    for (const [length, excluded] of privateNameDigests) {
      for (let index = 0; index + length <= word.length; index++) {
        const hash = Bun.CryptoHasher.hash("sha256", word.slice(index, index + length), "hex");
        if (excluded.includes(hash)) return true;
      }
    }
  }
  return false;
}
