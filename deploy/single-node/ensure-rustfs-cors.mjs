// Applied by the `bucket` one-shot right after the attachments bucket exists
// (bind-mounted into raft-server:local, run with cwd=packages/server so the
// monorepo's @aws-sdk/client-s3 resolves).
//
// Why: browsers follow presigned URLs against S3_ENDPOINT directly, which is
// cross-origin from the web app (e.g. raft.example.com -> s3.example.com, or
// host:80 -> host:9000). RustFS ships no default bucket CORS rules, so direct
// upload PUT preflights fail unless CORS rules are installed.
//
// Idempotent: PutBucketCors replaces the whole configuration each run.
import { GetBucketCorsCommand, PutBucketCorsCommand, S3Client } from "@aws-sdk/client-s3";

const client = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: process.env.S3_REGION || "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
  },
});

const Bucket = process.env.S3_ATTACHMENTS_BUCKET;
await client.send(new PutBucketCorsCommand({
  Bucket,
  CORSConfiguration: {
    CORSRules: [{
      ID: "direct-upload",
      AllowedMethods: ["GET", "PUT", "POST", "HEAD"],
      AllowedOrigins: ["*"],
      AllowedHeaders: ["*"],
      ExposeHeaders: ["ETag", "x-amz-checksum-sha256"],
      MaxAgeSeconds: 3000,
    }],
  },
}));
const after = await client.send(new GetBucketCorsCommand({ Bucket }));
console.log("rustfs bucket CORS rules:", JSON.stringify(after.CORSRules ?? []));
