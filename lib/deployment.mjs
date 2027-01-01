// Ethereum mainnet. The application uses only this deployment. Keep the
// legacy CULT Governor and staking token separate from these contracts.
export const deploymentBlock = 26757262;
export const moduleABlock = 26757302;
export const activationBlock = 26757321;
export const governor = '0x8FAE1282F6aEf0EeD7333B33e61AA7F3287adac7';
export const registry = '0x02A34E113Fb73E77da8Ff86f8D98E40b8A635Fb5';
export const treasury = '0x87C46Dfe3eEDAb7823Be50Afe4c5b4443066175c';
export const vault = '0x624cb9e13F48C1836c757902988B715b38A5f008';
export const delegatee = '0x154a00fFcf4A16f828Bd822Ce30a3d15491EC95D';
export const launch = Object.freeze([
  '0x7E305b70e526cD0Cdcac973E035110204f83A614',
  '0xFa317e2407C1d33E85104948f1c473CF6733c4d0'
]);
export const runtimeHash = Object.freeze({
  governor: '0x9f24acc4e0ec14a5bf811bdcb0d590bbe8886de05ab5f8aa5e9d529bec437754',
  registry: '0xc225f725714e7dba30d2cd2bcc43d8474410117f65ed3f4b8c855eb514cea731',
  treasury: '0x96a09266e38c99fc2300f5e443c571473754201e409a651cc40cdbc10925fad4',
  vault: '0x26ad9a22634a10f2b59dda75d37754cbbd0303c829085b6da9fda75cd9c68193',
  delegatee: '0xfecef080eae94a6d592b2aa6eadbe37236f2b4b898e0aac0b50845b1f3b042d2',
  moduleA: '0x9c6817a6dd5038db47d92560ffe2ae8468307f0672131c33145b5b53ecd6c2c1',
  moduleB: '0x9c6817a6dd5038db47d92560ffe2ae8468307f0672131c33145b5b53ecd6c2c1'
});
