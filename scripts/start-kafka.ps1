# Starts the local single-broker Kafka (KRaft) installed at C:\kafka. Windows only.
# Kafka is not registered as a Windows service on this machine, so it has to be started after a reboot.
# `pnpm dev` calls this automatically when port 9092 is closed.
$ErrorActionPreference = 'Stop'
$jdk = Get-ChildItem 'C:\Program Files\Eclipse Adoptium' -Directory -ErrorAction SilentlyContinue |
  Where-Object Name -like 'jdk-17*' | Select-Object -First 1
if (-not $jdk) { throw 'Java 17 (Eclipse Temurin) was not found under C:\Program Files\Eclipse Adoptium.' }
if (-not (Test-Path 'C:\kafka\config\kraft\fixerity.properties')) { throw 'C:\kafka\config\kraft\fixerity.properties was not found.' }
# Kafka writes its metadata snapshots ('*.checkpoint') read-only. At start it renames the old ones to
# '*.checkpoint.deleted' and removes them, and on Windows both steps fail on a read-only file: the broker stops with
# AccessDeniedException. Clearing the flag (nothing is deleted here) lets Kafka retire them itself.
Get-ChildItem 'C:\kafka\data\__cluster_metadata-0' -Filter '*.checkpoint*' -ErrorAction SilentlyContinue |
  Where-Object IsReadOnly | ForEach-Object { $_.IsReadOnly = $false }
$env:JAVA_HOME = $jdk.FullName
$env:KAFKA_HEAP_OPTS = '-Xmx512M -Xms256M'
& 'C:\kafka\bin\windows\kafka-server-start.bat' 'C:\kafka\config\kraft\fixerity.properties'
