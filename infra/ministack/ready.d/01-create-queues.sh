#!/bin/sh
# Creates the SQS queues used by the service. Runs inside the MiniStack container
# (POSIX sh: MiniStack executes init scripts with busybox `sh`).
# The DLQ is created first so the main queue can point its RedrivePolicy at it.
set -eu

WAGER_DLQ=wager-transactions-dlq.fifo
WAGER_QUEUE=wager-transactions.fifo
EVENTS_QUEUE=wallet-events.fifo
MAX_RECEIVE_COUNT="${SQS_MAX_RECEIVE_COUNT:-5}"
VISIBILITY_TIMEOUT="${SQS_VISIBILITY_TIMEOUT:-30}"

awslocal sqs create-queue --queue-name "$WAGER_DLQ" \
  --attributes FifoQueue=true,ContentBasedDeduplication=false,MessageRetentionPeriod=1209600 >/dev/null
DLQ_URL=$(awslocal sqs get-queue-url --queue-name "$WAGER_DLQ" --query QueueUrl --output text)
DLQ_ARN=$(awslocal sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names QueueArn --query Attributes.QueueArn --output text)

cat > /tmp/wager-queue-attributes.json <<JSON
{
  "FifoQueue": "true",
  "ContentBasedDeduplication": "false",
  "VisibilityTimeout": "$VISIBILITY_TIMEOUT",
  "RedrivePolicy": "{\"deadLetterTargetArn\":\"$DLQ_ARN\",\"maxReceiveCount\":\"$MAX_RECEIVE_COUNT\"}"
}
JSON
awslocal sqs create-queue --queue-name "$WAGER_QUEUE" --attributes file:///tmp/wager-queue-attributes.json >/dev/null

awslocal sqs create-queue --queue-name "$EVENTS_QUEUE" \
  --attributes FifoQueue=true,ContentBasedDeduplication=false,MessageRetentionPeriod=1209600 >/dev/null

echo "queues ready: $WAGER_QUEUE (redrive -> $WAGER_DLQ, maxReceiveCount=$MAX_RECEIVE_COUNT, visibility=${VISIBILITY_TIMEOUT}s), $EVENTS_QUEUE"
