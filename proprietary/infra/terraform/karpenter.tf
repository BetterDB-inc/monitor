# IAM roles for Karpenter controller and nodes
module "karpenter" {
  source  = "terraform-aws-modules/eks/aws//modules/karpenter"
  version = "~> 20.0"

  cluster_name = module.eks.cluster_name

  # Create the IAM role for the Karpenter controller (via IRSA)
  enable_irsa            = true
  irsa_oidc_provider_arn = module.eks.oidc_provider_arn

  # Controller policy for Karpenter v1 (the module default is the v0.3x policy).
  # The extra statement covers permissions newer controllers require that this
  # module version predates: 1.7 (ListInstanceProfiles) and 1.12
  # (DescribeInstanceStatus).
  enable_v1_permissions = true
  iam_policy_statements = [{
    sid       = "AllowKarpenterV1Additions"
    actions   = ["iam:ListInstanceProfiles", "ec2:DescribeInstanceStatus"]
    resources = ["*"]
  }]

  # Create the IAM role and instance profile for nodes Karpenter launches
  create_node_iam_role = true
  node_iam_role_additional_policies = {
    AmazonSSMManagedInstanceCore = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
  }

  tags = {
    Project   = var.project_name
    ManagedBy = "terraform"
  }
}

# Karpenter's CRDs, in their own release: Helm never upgrades CRDs shipped in
# a chart's crds/ directory, so the main chart would leave them stale. Keep
# both versions identical (karpenter.sh/docs/upgrading/upgrade-guide).
resource "helm_release" "karpenter_crd" {
  namespace        = "karpenter"
  create_namespace = true
  name             = "karpenter-crd"
  repository       = "oci://public.ecr.aws/karpenter"
  chart            = "karpenter-crd"
  version          = "1.14.5"
  wait             = true

  depends_on = [module.eks]
}

# Deploy Karpenter via Helm
resource "helm_release" "karpenter" {
  namespace        = "karpenter"
  create_namespace = true
  name             = "karpenter"
  repository       = "oci://public.ecr.aws/karpenter"
  chart            = "karpenter"
  version          = "1.14.5"
  skip_crds        = true
  wait             = true

  # The chart's required pod anti-affinity allows one controller per node, and
  # Karpenter must run on the system node group (one node). A second replica
  # stays Pending forever, which leaves the PodDisruptionBudget with zero
  # allowed disruptions and makes every system node drain fail.
  set {
    name  = "replicas"
    value = "1"
  }

  set {
    name  = "settings.clusterName"
    value = module.eks.cluster_name
  }

  set {
    name  = "settings.clusterEndpoint"
    value = module.eks.cluster_endpoint
  }

  set {
    name  = "serviceAccount.annotations.eks\\.amazonaws\\.com/role-arn"
    value = module.karpenter.iam_role_arn
  }

  set {
    name  = "settings.interruptionQueue"
    value = module.karpenter.queue_name
  }

  depends_on = [
    module.eks,
    module.karpenter,
    helm_release.karpenter_crd
  ]
}

# NodePool — defines what kind of pods Karpenter should provision for
resource "kubectl_manifest" "karpenter_node_pool" {
  yaml_body = <<-YAML
    apiVersion: karpenter.sh/v1
    kind: NodePool
    metadata:
      name: default
    spec:
      template:
        spec:
          nodeClassRef:
            group: karpenter.k8s.aws
            kind: EC2NodeClass
            name: default
          requirements:
            - key: karpenter.sh/capacity-type
              operator: In
              values: ["on-demand"]
            - key: node.kubernetes.io/instance-type
              operator: In
              values: ["t3.medium", "t3.large", "t3.xlarge"]
            - key: topology.kubernetes.io/zone
              operator: In
              values: ${jsonencode(var.availability_zones)}
      limits:
        cpu: "320"
        memory: "800Gi"
      disruption:
        consolidationPolicy: WhenEmptyOrUnderutilized
        consolidateAfter: 60s
  YAML

  depends_on = [helm_release.karpenter]
}

# EC2NodeClass — defines the AWS-specific node configuration
resource "kubectl_manifest" "karpenter_node_class" {
  yaml_body = <<-YAML
    apiVersion: karpenter.k8s.aws/v1
    kind: EC2NodeClass
    metadata:
      name: default
    spec:
      amiSelectorTerms:
        - alias: al2023@latest
      role: ${module.karpenter.node_iam_role_name}
      subnetSelectorTerms:
        - tags:
            karpenter.sh/discovery: ${module.eks.cluster_name}
      securityGroupSelectorTerms:
        - tags:
            karpenter.sh/discovery: ${module.eks.cluster_name}
      tags:
        karpenter.sh/discovery: ${module.eks.cluster_name}
        Project: ${var.project_name}
  YAML

  depends_on = [helm_release.karpenter]
}
