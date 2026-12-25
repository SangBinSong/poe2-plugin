export interface EnginePinnedFile {
  relativePath: string;
  url: string;
  bytes: number;
  sha256: string;
}

export interface EngineManifest {
  version: string;
  releaseTagUrl: string;
  portableZipUrl: string;
  portableZipBytes: number;
  portableZipSha256: string;
  excludeGlobs: string[];
  expectedSubsetFileCount: number;
  expectedSubsetBytes: number;
  separateRawFiles: EnginePinnedFile[];
  knownMissingNodeIds: number[];
}

export const ENGINE_MANIFEST_V0_28_0: EngineManifest = {
  version: "v0.28.0",
  releaseTagUrl: "https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases/tag/v0.28.0",
  portableZipUrl:
    "https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/releases/download/v0.28.0/PathOfBuildingCommunity-PoE2-Portable.zip",
  portableZipBytes: 495745946,
  portableZipSha256: "c16c5187a75c4ebab14875ec69bd3e67941423b14cc9077f838d424d90a71d60",
  excludeGlobs: ["TreeData/0_*"],
  expectedSubsetFileCount: 1298,
  expectedSubsetBytes: 41636090,
  separateRawFiles: [
    {
      relativePath: "HeadlessWrapper.lua",
      url: "https://raw.githubusercontent.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/v0.28.0/src/HeadlessWrapper.lua",
      bytes: 2494,
      sha256: "c23402983ee99e683108f3da7182a67837fd76bf3594ae5cb91906ce691e16ad"
    },
    {
      relativePath: "_SimpleGraphic.def.lua",
      url: "https://raw.githubusercontent.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/v0.28.0/src/_SimpleGraphic.def.lua",
      bytes: 13495,
      sha256: "2466cf30b4ebd7633a499374aacba812dc8093c679c6158e47fa8e023e5957fe"
    }
  ],
  knownMissingNodeIds: [24665, 63710, 35715, 28429, 26353, 950, 53403, 50198, 10889, 51916, 54579, 16732]
};
