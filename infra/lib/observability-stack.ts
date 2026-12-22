import { Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as cw from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subs from "aws-cdk-lib/aws-sns-subscriptions";
import type * as lambda from "aws-cdk-lib/aws-lambda";
import type { Construct } from "constructs";
import type { MyeConfig } from "./config.js";

export interface ObservabilityStackProps extends StackProps {
  cfg: MyeConfig;
  functions: lambda.IFunction[];
}

/** Cost and health guardrails: budgets at $20/$50, Lambda error/throttle alarms, daily token alarm. */
export class ObservabilityStack extends Stack {
  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);
    const { cfg } = props;
    const topic = new sns.Topic(this, "Alerts", { displayName: `mye-${cfg.envName}-alerts` });
    topic.addSubscription(new subs.EmailSubscription(cfg.budgetEmail));
    const action = new cwActions.SnsAction(topic);

    for (const limit of [20, 50]) {
      new budgets.CfnBudget(this, `Budget${limit}`, {
        budget: { budgetName: `mye-${cfg.envName}-${limit}usd`, budgetType: "COST", timeUnit: "MONTHLY", budgetLimit: { amount: limit, unit: "USD" } },
        notificationsWithSubscribers: [
          {
            notification: { notificationType: "ACTUAL", comparisonOperator: "GREATER_THAN", threshold: 80, thresholdType: "PERCENTAGE" },
            subscribers: [{ subscriptionType: "EMAIL", address: cfg.budgetEmail }],
          },
          {
            notification: { notificationType: "FORECASTED", comparisonOperator: "GREATER_THAN", threshold: 100, thresholdType: "PERCENTAGE" },
            subscribers: [{ subscriptionType: "EMAIL", address: cfg.budgetEmail }],
          },
        ],
      });
    }

    props.functions.forEach((f, i) => {
      new cw.Alarm(this, `Errors${i}`, {
        metric: f.metricErrors({ period: Duration.minutes(5) }),
        threshold: 5,
        evaluationPeriods: 1,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
        alarmDescription: `${f.node.path} errors`,
      }).addAlarmAction(action);
      new cw.Alarm(this, `Throttles${i}`, {
        metric: f.metricThrottles({ period: Duration.minutes(5) }),
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
        alarmDescription: `${f.node.path} throttles`,
      }).addAlarmAction(action);
    });

    // Published by the model router (py-kit) per call: namespace Mye, metric TokensUsed.
    new cw.Alarm(this, "DailyTokens", {
      metric: new cw.Metric({ namespace: "Mye", metricName: "TokensUsed", statistic: "Sum", period: Duration.days(1) }),
      threshold: cfg.dailyTokenAlarm,
      evaluationPeriods: 1,
      treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      alarmDescription: "Daily model tokens above budget",
    }).addAlarmAction(action);
  }
}
