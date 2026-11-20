param(
  [ValidateSet('linux/amd64','linux/arm64')][string]$Platform = 'linux/amd64',
  [string]$WebApiUrl = 'https://api.example.com'
)
$ErrorActionPreference = 'Stop'
$images = @{ api='api'; worker='worker'; web='web'; migrator='migrate' }
foreach ($imageName in $images.Keys) {
  $buildArgs = if ($imageName -eq 'web') { @('--build-arg', "NEXT_PUBLIC_API_URL=$WebApiUrl") } else { @() }
  docker buildx build --platform $Platform --load @buildArgs -f "infra/docker/$($images[$imageName]).Dockerfile" -t "floz-${imageName}:phase12" .
  if ($LASTEXITCODE) { exit $LASTEXITCODE }
}
