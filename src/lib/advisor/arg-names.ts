/** The name forms the advisor tools accept for values that reach a command line. */
import { z } from 'zod';
import { existingReleaseProblem, logsNamespaceProblem } from './existing-release.js';

const named = (pattern: RegExp, what: string) => z.string().regex(pattern, what);

export const namespaceName = () =>
  z.string().refine((ns) => logsNamespaceProblem(ns) === '', 'a Kubernetes namespace name');

export const helmReleaseName = () =>
  z.string().refine((name) => existingReleaseProblem({ name, namespace: 'default' }) === '', 'a Helm release name');

export const gitBranchName = () => named(/^[A-Za-z0-9_][\w.\/+@#%=,-]*$/, 'a git branch name');

/** Uppercase, `_` and the longer length are for buckets made before the current naming rules. */
export const s3BucketName = () => named(/^[A-Za-z0-9][A-Za-z0-9._-]{2,254}$/, 'an S3 bucket name');

export const awsRegionName = () => named(/^[a-z]+(-[a-z0-9]+)+$/, 'an AWS region');

export const azureStorageAccountName = () => named(/^[a-z0-9]{3,24}$/, 'an Azure storage account name');

export const azureContainerName = () =>
  named(/^(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'an Azure Blob container name');

export const azureQueueName = () =>
  named(/^(?!.*--)[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'an Azure Storage Queue name');

/** Azure allows parentheses here, so the command line quotes the value as well. */
export const azureResourceGroupName = () =>
  named(/^(?!-)[\p{L}\p{N}_.()-]{0,89}[\p{L}\p{N}_()-]$/u, 'an Azure resource group name');

export const azureLocationName = () => named(/^[A-Za-z0-9]+$/, 'an Azure region name such as eastus');

export const aksClusterName = () =>
  named(/^[A-Za-z0-9]([A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/, 'an AKS cluster name');
