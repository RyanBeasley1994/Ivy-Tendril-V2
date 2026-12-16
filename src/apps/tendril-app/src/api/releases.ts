export interface BuildRequest {
  revision: string;
  publish: boolean;
}

export interface ReleaseStatus {
  channel: string;
  installed: string;
  update: string;
  provider: null | {
    branch: string;
    revision: string | null;
    targets: string[];
    busy: boolean;
    history: {
      id: number;
      revision: string;
      started: string;
      stage: string;
      publish: boolean;
      steps: string[];
    }[];
  };
}
