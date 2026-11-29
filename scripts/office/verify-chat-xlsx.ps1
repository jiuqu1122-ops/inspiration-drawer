# Optional Windows integration smoke. Generate both samples with the Rust
# reopens_xlsx_fixtures_from_the_create_file_writer test and CHAT_XLSX_FIXTURE_DIR.
# Use 32-bit Windows PowerShell for a 32-bit WPS/Excel COM registration.
param(
    [Parameter(Mandatory)][string]$FixtureDirectory,
    [ValidateSet('ket.Application', 'Excel.Application')][string]$ProgId = 'ket.Application'
)
$ErrorActionPreference = 'Stop'
$dir = (Resolve-Path -LiteralPath $FixtureDirectory).ProviderPath

function Assert-Cell($sheet, [string]$address, $expected, [bool]$isFormula = $true) {
    $cell = $sheet.Range($address)
    $actual = $cell.Value2
    if ([bool]$cell.HasFormula -ne $isFormula) { throw "$($sheet.Name)!$address HasFormula mismatch" }
    if ($expected -is [string]) {
        $ok = $actual -is [string] -and $actual -ceq $expected
    } else {
        $ok = $actual -is [ValueType] -and [Math]::Abs([double]$actual - $expected) -lt 1e-9
    }
    if (-not $ok) { throw "$($sheet.Name)!$address expected [$expected], got [$actual]" }
    Write-Output "$($sheet.Name)!$address = $actual"
}

$app = New-Object -ComObject $ProgId
$book = $null
$ownInstance = $false
try {
    # Never change or close a pre-existing interactive session.
    if ($app.Visible -or $app.Workbooks.Count -ne 0) { throw 'A private empty spreadsheet instance is required.' }
    $ownInstance = $true
    $app.DisplayAlerts = $false
    $app.AutomationSecurity = 3  # msoAutomationSecurityForceDisable
    Write-Output "Engine: $ProgId $($app.Version); read-only opens, links disabled, no explicit Calculate or Save"

    $book = $app.Workbooks.Open((Join-Path $dir 'stock-replenishment.xlsx'), 0, $true)
    $stock = $book.Worksheets.Item(1)
    Assert-Cell $stock 'D2' 12
    Assert-Cell $stock 'F4' 15
    Assert-Cell $stock 'G2' '需补货'
    $stock.Range('B2').Value2 = 17.0
    Assert-Cell $stock 'D2' 3
    Assert-Cell $stock 'F4' 3.75
    $book.Close($false)
    $book = $null

    $book = $app.Workbooks.Open((Join-Path $dir 'assessment-summary.xlsx'), 0, $true)
    $summary = $book.Worksheets.Item(1)
    $scores = $book.Worksheets.Item(2)
    Assert-Cell $summary 'B2' 80
    Assert-Cell $summary 'B3' 2
    Assert-Cell $summary 'B4' '林&晓：待复核'
    Assert-Cell $summary 'B5' '=SUM(1,2)' $false
    $scores.Range('B2').Value2 = 95.0
    Assert-Cell $scores 'C2' '达标'
    Assert-Cell $summary 'B2' 88.3
    Assert-Cell $summary 'B3' 3
    Assert-Cell $summary 'B4' '林&晓：达标'
    $scores.Range('A2').Value2 = '唐'
    Assert-Cell $summary 'B4' '唐：达标'
} finally {
    if ($null -ne $book) { $book.Close($false) }
    if ($ownInstance) { $app.Quit() }
    [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app)
}
