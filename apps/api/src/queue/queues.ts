export const QUEUE_TRANSCODE = "transcode";

/** Payload sent to the transcode queue. */
export interface TranscodeJobData {
  jobId: string;
  inputKey: string;
}
