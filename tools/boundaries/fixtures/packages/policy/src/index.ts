// Violation: policy importing orchestration (rule core-no-upward).
import { orchestrationMarker } from '../../orchestration/src/index.ts';

export const badPolicy = orchestrationMarker;
